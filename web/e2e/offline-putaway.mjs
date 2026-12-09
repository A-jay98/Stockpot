// End-to-end check of offline put-away (architecture-m3 §9): with the network off, add or tick
// free-text items, put them away, reload, go back online and sync. Every stock row must keep a
// product the server also has, the list items must be gone and no rev-0 ghost rows may remain.
//
// Needs the real stack: Postgres, `stockpot serve` and the built PWA on STOCKPOT_PUBLIC_URL
// (see `make e2e`). Seeds its own household through psql, so run it on a scratch database.
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, devices } from 'playwright'

const BASE = process.env.STOCKPOT_PUBLIC_URL ?? 'http://localhost:5173'
const DB = process.env.STOCKPOT_DATABASE_URL
if (!DB) throw new Error('STOCKPOT_DATABASE_URL is not set')

const sql = (q) =>
  execFileSync('psql', [DB, '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim()
const lit = (s) => `'${String(s).replaceAll("'", "''")}'`

/** A fresh household (its trigger adds the default locations and list), a session and a product. */
function seedHousehold() {
  const ids = {
    user: randomUUID(),
    household: randomUUID(),
    tomato: randomUUID(),
  }
  const token = randomUUID() + randomUUID()
  const hash = createHash('sha256').update(token).digest('hex')
  sql(`BEGIN;
    INSERT INTO app_user (id, display_name, status, system_role) VALUES (${lit(ids.user)}, 'E2E', 'active', 'user');
    INSERT INTO household (id, name, created_by) VALUES (${lit(ids.household)}, 'E2E home', ${lit(ids.user)});
    INSERT INTO membership (user_id, household_id, role) VALUES (${lit(ids.user)}, ${lit(ids.household)}, 'owner');
    -- Onboarded: no welcome tour, tips or news in the way.
    INSERT INTO user_onboarding (user_id, seen, whats_new_seen, known_until)
      VALUES (${lit(ids.user)}, '{"welcome": 100}', '9999', '9999-12-31');
    INSERT INTO session (id, token_hash, user_id, household_id, provider, expires_at)
      VALUES (${lit(randomUUID())}, '\\x${hash}', ${lit(ids.user)}, ${lit(ids.household)}, 'e2e', now() + interval '1 day');
    INSERT INTO product (id, household_id, name) VALUES (${lit(ids.tomato)}, ${lit(ids.household)}, 'Tomato');
    COMMIT;`)
  ids.list = sql(`SELECT id FROM shopping_list WHERE household_id = ${lit(ids.household)}`)
  return { ids, token }
}

/** A list item from before every item had a product (pre-#18): text only. */
function legacyItem(hh, list, text) {
  const id = randomUUID()
  sql(`INSERT INTO shopping_item (id, household_id, list_id, text, sort)
    VALUES (${lit(id)}, ${lit(hh)}, ${lit(list)}, ${lit(text)}, 10)`)
  return id
}

/** Reads every replica table and the outbox from the page's IndexedDB. */
const replica = (page) =>
  page.evaluate(async () => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('stockpot')
      r.onsuccess = () => res(r.result)
      r.onerror = () => rej(r.error)
    })
    const out = {}
    const names = [...db.objectStoreNames]
    const tx = db.transaction(names, 'readonly')
    await Promise.all(
      names.map(
        (n) =>
          new Promise((res) => {
            const r = tx.objectStore(n).getAll()
            r.onsuccess = () => {
              out[n] = r.result
              res()
            }
          }),
      ),
    )
    db.close()
    return out
  })

const failures = []
const check = (name, ok, detail) => {
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`,
  )
  if (!ok) failures.push(name)
}

/** Waits until the outbox is empty and nothing optimistic (rev 0) is left, or times out. */
async function settled(page, timeout = 20_000) {
  const end = Date.now() + timeout
  let r
  while (Date.now() < end) {
    r = await replica(page)
    const ghosts = Object.entries(r).flatMap(([t, rows]) =>
      t === 'outbox' || t === 'meta' || t === 'blob_queue'
        ? []
        : rows.filter((x) => x.rev === 0).map((x) => `${t}:${x.id}`),
    )
    if (r.outbox.filter((o) => o.status !== 'rejected').length === 0 && ghosts.length === 0)
      return { r, ghosts }
    await page.waitForTimeout(250)
  }
  const ghosts = Object.entries(r).flatMap(([t, rows]) =>
    t === 'outbox' || t === 'meta' || t === 'blob_queue'
      ? []
      : rows.filter((x) => x.rev === 0).map((x) => `${t}:${x.id}`),
  )
  return { r, ghosts }
}

/** On a failed step: saves a screenshot and prints the page text, then rethrows. */
async function explain(page, error) {
  const dir = process.env.E2E_ARTIFACTS ?? tmpdir()
  mkdirSync(dir, { recursive: true })
  const shot = join(dir, `offline-putaway-${Date.now()}.png`)
  await page.screenshot({ path: shot })
  console.log(
    `  screenshot: ${shot}\n  page text: ${await page.evaluate(() => document.body.textContent)}`,
  )
  throw error
}

/** Waits until `n` list items are ticked in the replica (the tick is written asynchronously). */
async function ticked(page, n) {
  for (let i = 0; i < 40; i++) {
    if ((await replica(page)).shopping_item.filter((x) => x.checkedAt).length >= n) return
    await page.waitForTimeout(100)
  }
  throw new Error(`expected ${n} ticked items`)
}

/** Server-side state of the given household's stock and list. */
function server(hh) {
  const rows = (q) => {
    const out = sql(`SELECT coalesce(json_agg(t), '[]') FROM (${q}) t`)
    return JSON.parse(out)
  }
  return {
    stock: rows(`SELECT s.id, s.product_id, p.name, p.deleted_at IS NULL AS live FROM stock_item s
      LEFT JOIN product p ON p.id = s.product_id WHERE s.household_id = ${lit(hh)} AND s.deleted_at IS NULL`),
    items: rows(
      `SELECT id, text FROM shopping_item WHERE household_id = ${lit(hh)} AND deleted_at IS NULL`,
    ),
    products: rows(
      `SELECT id, name FROM product WHERE household_id = ${lit(hh)} AND deleted_at IS NULL`,
    ),
  }
}

async function open(browser, token) {
  const ctx = await browser.newContext({ ...devices['Pixel 7'] })
  const url = new URL(BASE)
  await ctx.addCookies([
    {
      name: '__Host-stockpot_session',
      value: token,
      domain: url.hostname,
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ])
  const page = await ctx.newPage()
  page.on('pageerror', (e) => check(`no uncaught page error (${e.message})`, false))
  page.on('console', (m) => {
    // Failed requests while the network is off are expected.
    if (m.type() === 'error' && !/ERR_INTERNET_DISCONNECTED|Failed to fetch/.test(m.text()))
      console.log('  console:', m.text())
  })
  await page.goto(`${BASE}/shopping`)
  // The service worker must control the page so a reload works with the network off.
  await page.evaluate(() => navigator.serviceWorker.ready)
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) await page.reload()
  await page.getByLabel('Item name').waitFor()
  const { r, ghosts } = await settled(page)
  check(
    'first sync complete',
    r.outbox.length === 0 && ghosts.length === 0 && r.shopping_list.length > 0,
  )
  return { ctx, page }
}

/** Ticks the named items, puts them all away, reloads offline, then goes online and syncs. */
async function putAwayOffline(page, ctx, names, { addFirst = [], tick = true, beforeOnline } = {}) {
  await ctx.setOffline(true)
  for (const n of addFirst) {
    await page.getByLabel('Item name').fill(n)
    await page.getByLabel('Item name').press('Enter')
  }
  if (tick) for (const n of names) await page.getByRole('checkbox', { name: `Check ${n}` }).click()
  await page
    .getByRole('button', { name: `Move ${names.length} to inventory` })
    .click({ timeout: 8000 })
    .catch((e) => explain(page, e))
  await page.getByRole('button', { name: 'Add to inventory' }).click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await page.reload()
  await page
    .getByLabel('Item name')
    .waitFor({ timeout: 8000 })
    .catch((e) => explain(page, e))
  const offline = await replica(page)
  check(
    'offline: optimistic stock rows have a product',
    offline.stock_item.length === names.length && offline.stock_item.every((s) => s.productId),
    offline.stock_item,
  )
  check('offline: commands queued', offline.outbox.length > 0)
  if (beforeOnline) beforeOnline()
  await ctx.setOffline(false) // the app syncs on the browser's own "online" event
  return settled(page)
}

function assertSynced(label, hh, r, ghosts, want) {
  const s = server(hh)
  check(`${label}: no rev-0 ghost rows`, ghosts.length === 0, ghosts)
  check(
    `${label}: outbox empty`,
    r.outbox.length === 0,
    r.outbox.map((o) => [o.type, o.status, o.error]),
  )
  check(`${label}: server has ${want.length} stock rows`, s.stock.length === want.length, s.stock)
  check(`${label}: no local-only stock rows`, r.stock_item.length === s.stock.length, r.stock_item)
  for (const st of s.stock) {
    const local = r.stock_item.find((x) => x.id === st.id)
    check(`${label}: ${st.name} stock row has a live product`, !!st.product_id && st.live, st)
    check(
      `${label}: ${st.name} local row matches server product`,
      local?.productId === st.product_id,
      { local: local?.productId, server: st.product_id },
    )
    check(
      `${label}: ${st.name} product is in the replica`,
      r.product.some((p) => p.id === st.product_id),
    )
  }
  check(
    `${label}: stocked names`,
    JSON.stringify(s.stock.map((x) => x.name).sort()) === JSON.stringify([...want].sort()),
    s.stock.map((x) => x.name),
  )
  check(`${label}: list items gone on server`, s.items.length === 0, s.items)
  check(`${label}: list items gone locally`, r.shopping_item.length === 0, r.shopping_item)
  return s
}

/** Runs one case; a thrown step fails it without skipping the others. */
async function scenario(name, run) {
  console.log(`-- ${name}`)
  try {
    await run()
  } catch (e) {
    check(`${name}: ran to the end`, false, e.message)
  }
}

const browser = await chromium.launch()
try {
  // 1. Free text that matches nothing, plus free text naming an existing product (plural, case).
  await scenario('free text', async () => {
    const { ids, token } = seedHousehold()
    const { ctx, page } = await open(browser, token)
    const { r, ghosts } = await putAwayOffline(page, ctx, ['Zorbleberry jam', 'Tomato'], {
      addFirst: ['Zorbleberry jam', 'TOMATOES'],
    })
    const s = assertSynced('free text', ids.household, r, ghosts, ['Zorbleberry jam', 'Tomato'])
    check(
      'free text: existing product reused',
      s.stock.some((x) => x.product_id === ids.tomato),
    )
    check(
      'free text: no duplicate tomato product',
      s.products.filter((p) => /^tomato/i.test(p.name)).length === 1,
      s.products,
    )
    await ctx.close()
  })
  // 2. Ticked offline first (no put-away yet), put away later in the same offline session.
  await scenario('tick then put away', async () => {
    const { ids, token } = seedHousehold()
    const { ctx, page } = await open(browser, token)
    await ctx.setOffline(true)
    await page.getByLabel('Item name').fill('Quargel cheese')
    await page.getByLabel('Item name').press('Enter')
    await page.getByRole('checkbox', { name: 'Check Quargel cheese' }).click()
    await ticked(page, 1)
    await page.reload()
    await page.getByLabel('Item name').waitFor()
    const { r, ghosts } = await putAwayOffline(page, ctx, ['Quargel cheese'], { tick: false })
    assertSynced('tick then put away', ids.household, r, ghosts, ['Quargel cheese'])
    await ctx.close()
  })
  // 3. Legacy items without a product: one new name, one naming an existing product.
  await scenario('legacy', async () => {
    const { ids, token } = seedHousehold()
    legacyItem(ids.household, ids.list, 'Old-style kumquats')
    legacyItem(ids.household, ids.list, 'tomato')
    const { ctx, page } = await open(browser, token)
    const before = await replica(page)
    check(
      'legacy: replica has items without productId',
      before.shopping_item.filter((i) => !i.productId).length === 2,
      before.shopping_item,
    )
    const { r, ghosts } = await putAwayOffline(page, ctx, ['Old-style kumquats', 'tomato'])
    const s = assertSynced('legacy', ids.household, r, ghosts, ['Old-style kumquats', 'Tomato'])
    check(
      'legacy: existing product reused',
      s.stock.some((x) => x.product_id === ids.tomato),
    )
    await ctx.close()
  })
  // 4. The server rejects the tick: the list was deleted on another device meanwhile.
  await scenario('rejected', async () => {
    const { ids, token } = seedHousehold()
    const { ctx, page } = await open(browser, token)
    const { r, ghosts } = await putAwayOffline(page, ctx, ['Vanishing figs'], {
      addFirst: ['Vanishing figs'],
      beforeOnline: () =>
        sql(`UPDATE shopping_list SET deleted_at = now() WHERE id = ${lit(ids.list)};
          UPDATE shopping_item SET deleted_at = now() WHERE list_id = ${lit(ids.list)}`),
    })
    const s = server(ids.household)
    const rejected = r.outbox.filter((o) => o.status === 'rejected')
    check('rejected: server has no stock', s.stock.length === 0, s.stock)
    check('rejected: no local stock left', r.stock_item.length === 0, r.stock_item)
    check('rejected: no rev-0 ghost rows', ghosts.length === 0, ghosts)
    check(
      'rejected: rejection shown for review',
      rejected.length > 0,
      r.outbox.map((o) => [o.type, o.status]),
    )
    check(
      'rejected: no ghost product',
      !r.product.some((p) => p.name === 'Vanishing figs' && p.rev === 0),
      r.product.filter((p) => p.rev === 0),
    )
    await ctx.close()
  })
} finally {
  await browser.close()
}
if (failures.length) {
  console.log(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nall checks passed')
