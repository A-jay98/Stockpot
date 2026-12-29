// End-to-end check of meal planning (architecture-meal-planning §11), with a second household
// member syncing: plan a typed meal offline, reload, sync; add key items; shop for it; tick them
// (which puts them away); "I cooked this"; leftovers tomorrow, on both devices.
//
// Needs the real stack (see `make e2e`); seeds its own household through psql.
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
const rows = (q) => JSON.parse(sql(`SELECT coalesce(json_agg(t), '[]') FROM (${q}) t`))

/** A household of two, each with a session. */
function seed() {
  const household = randomUUID()
  const people = ['Alex', 'Sam'].map((name) => ({
    name,
    id: randomUUID(),
    token: randomUUID() + randomUUID(),
  }))
  const [alex, sam] = people
  sql(`BEGIN;
    ${people
      .map(
        (p) =>
          `INSERT INTO app_user (id, display_name, status, system_role) VALUES (${lit(p.id)}, ${lit(p.name)}, 'active', 'user');`,
      )
      .join('\n')}
    INSERT INTO household (id, name, created_by) VALUES (${lit(household)}, 'E2E home', ${lit(alex.id)});
    INSERT INTO membership (user_id, household_id, role) VALUES (${lit(alex.id)}, ${lit(household)}, 'owner');
    INSERT INTO membership (user_id, household_id, role) VALUES (${lit(sam.id)}, ${lit(household)}, 'member');
    ${people
      .map(
        (p) => `INSERT INTO user_onboarding (user_id, seen, whats_new_seen, known_until)
          VALUES (${lit(p.id)}, '{"welcome": 100}', '9999', '9999-12-31');
        INSERT INTO session (id, token_hash, user_id, household_id, provider, expires_at)
          VALUES (${lit(randomUUID())}, '\\x${createHash('sha256').update(p.token).digest('hex')}',
            ${lit(p.id)}, ${lit(household)}, 'e2e', now() + interval '1 day');`,
      )
      .join('\n')}
    COMMIT;`)
  return { household, alex, sam }
}

const failures = []
const check = (name, ok, detail) => {
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`,
  )
  if (!ok) failures.push(name)
}

/** The outbox, from the page's IndexedDB. */
const outbox = (page) =>
  page.evaluate(async () => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('stockpot')
      r.onsuccess = () => res(r.result)
      r.onerror = () => rej(r.error)
    })
    const out = await new Promise((res) => {
      const r = db.transaction('outbox').objectStore('outbox').getAll()
      r.onsuccess = () => res(r.result)
    })
    db.close()
    return out
  })

async function synced(page, label) {
  let left = []
  for (let i = 0; i < 80; i++) {
    left = await outbox(page)
    if (!left.length) return
    await page.waitForTimeout(250)
  }
  check(
    `outbox synced (${label})`,
    false,
    left.map((o) => [o.type, o.status, o.error]),
  )
}

async function open(browser, token) {
  const ctx = await browser.newContext({ ...devices['Pixel 7'] })
  await ctx.addCookies([
    {
      name: '__Host-stockpot_session',
      value: token,
      domain: new URL(BASE).hostname,
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ])
  const page = await ctx.newPage()
  page.on('pageerror', (e) => check(`no uncaught page error (${e.message})`, false))
  await page.goto(`${BASE}/cook/plan`)
  await page.evaluate(() => navigator.serviceWorker.ready)
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) await page.reload()
  await page.getByRole('button', { name: 'Add dinner' }).first().waitFor()
  return { ctx, page }
}

const browser = await chromium.launch()
let page
try {
  const { household, alex, sam } = seed()
  const a = await open(browser, alex.token)
  const b = await open(browser, sam.token)
  page = a.page

  // Plan offline: a name is enough, then two key items.
  await a.ctx.setOffline(true)
  await page.getByRole('button', { name: 'Add dinner' }).first().click()
  await page.getByLabel('What are you making?').fill('Shakshuka')
  await page.getByLabel('What are you making?').press('Enter')
  const item = page.getByLabel('Add a key item')
  for (const name of ['Zorbleberries', 'Quibbleroot']) {
    await item.fill(name)
    await item.press('Enter')
    await page.getByRole('button', { name: new RegExp(`^${name}: need`) }).waitFor()
  }
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await page.reload()
  await page.getByText('Shakshuka').first().waitFor()
  check('offline: the plan survives a reload', (await outbox(page)).length > 0)
  await a.ctx.setOffline(false)
  await synced(page, 'plan')
  const entries = rows(
    `SELECT id, slot, title, span, people FROM plan_entry WHERE household_id = ${lit(household)} AND deleted_at IS NULL`,
  )
  check(
    'one dinner on the server, covering two',
    entries.length === 1 && entries[0].slot === 'dinner' && entries[0].span === 2,
    entries,
  )

  // The other phone has it.
  await b.page.reload()
  await b.page.getByText('Shakshuka').first().waitFor()
  check('the second member sees the plan', true)

  // Shop for it.
  await page.getByRole('button', { name: 'Shop for this' }).click()
  await page.getByRole('button', { name: 'Add 2 to List' }).click()
  await page.getByText('Everything is on the List').waitFor()
  await synced(page, 'shop')
  const listed = rows(
    `SELECT text, origin, plan_managed FROM shopping_item WHERE household_id = ${lit(household)} AND deleted_at IS NULL`,
  )
  check(
    'both key items are on the List, from the plan',
    listed.length === 2 && listed.every((i) => i.origin === 'plan' && i.plan_managed),
    listed,
  )

  // The second member buys them; a tick outside a trip puts the item away.
  await b.page.goto(`${BASE}/`)
  for (const name of ['Zorbleberries', 'Quibbleroot']) {
    const box = b.page.getByRole('checkbox', { name: `Check ${name}` })
    await box.click()
    const add = b.page.getByRole('button', { name: 'Add to inventory' })
    await Promise.race([box.waitFor({ state: 'detached' }), add.waitFor().then(() => add.click())])
    await b.page.getByRole('dialog').waitFor({ state: 'hidden' })
  }
  await synced(b.page, 'tick')
  const stock = () =>
    rows(`SELECT p.name, s.amount_kind, s.portions, s.cook_session_id FROM stock_item s
      JOIN product p ON p.id = s.product_id
      WHERE s.household_id = ${lit(household)} AND s.deleted_at IS NULL ORDER BY p.name`)
  check('both are in the Kitchen', stock().length === 2, stock())

  // Cook it.
  await page.reload()
  await page
    .getByRole('button', { name: /Shakshuka/ })
    .first()
    .click()
  await page.getByRole('link', { name: 'Cook this' }).click()
  await page.waitForURL(/\/cook\/plan\/.+\/cook/)
  await page.getByRole('button', { name: 'Zorbleberries', exact: true }).click()
  await page.getByRole('button', { name: 'Save' }).click()
  await page
    .getByText(/^Cooked\./)
    .first()
    .waitFor()
  await synced(page, 'cook')
  check(
    'leftovers are in the Kitchen',
    stock().some((s) => s.amount_kind === 'portions' && s.cook_session_id),
    stock(),
  )

  // Leftovers tomorrow, on both phones.
  for (const [who, p] of [
    ['cook', page],
    ['second member', b.page],
  ]) {
    await p.goto(`${BASE}/cook/plan`)
    await p.reload()
    await p
      .getByText(/Leftover shakshuka|^Leftovers$/)
      .first()
      .waitFor()
    await p.getByText('Cooked', { exact: true }).waitFor()
    check(`${who}: cooked today, leftovers next`, true)
  }
} catch (e) {
  check('ran to the end', false, e.message)
  if (page) {
    const dir = process.env.E2E_ARTIFACTS ?? tmpdir()
    mkdirSync(dir, { recursive: true })
    const shot = join(dir, `meal-planning-${Date.now()}.png`)
    await page.screenshot({ path: shot })
    console.log(`  screenshot: ${shot}`)
  }
} finally {
  await browser.close()
}
if (failures.length) {
  console.log(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nall checks passed')
