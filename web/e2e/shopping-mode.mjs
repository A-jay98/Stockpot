// End-to-end check of shopping mode (architecture-m3 §8, architecture-ux-aplus §8): turn on "Show
// when I'm shopping", start shopping at a store, scan a code (typed into the scanner's manual
// field) to tick its list item with a best before, then Finish trip and put the cart away in one
// tap. The server must end with a finished, shared trip at that store, the tick in the trip, the
// purchase at the store and the stock item carrying the picked date in its usual spot.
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

const MILK_CODE = '068700115202' // printed on the pack; stored as GTIN-14

function seed() {
  const ids = {
    user: randomUUID(),
    sam: randomUUID(),
    household: randomUUID(),
    store: randomUUID(),
    milk: randomUUID(),
    item: randomUUID(),
  }
  const token = randomUUID() + randomUUID()
  const hash = createHash('sha256').update(token).digest('hex')
  sql(`BEGIN;
    INSERT INTO app_user (id, display_name, status, system_role) VALUES (${lit(ids.user)}, 'E2E', 'active', 'user');
    INSERT INTO household (id, name, created_by) VALUES (${lit(ids.household)}, 'E2E home', ${lit(ids.user)});
    INSERT INTO membership (user_id, household_id, role) VALUES (${lit(ids.user)}, ${lit(ids.household)}, 'owner');
    INSERT INTO app_user (id, display_name, status, system_role) VALUES (${lit(ids.sam)}, 'Sam Lee', 'active', 'user');
    INSERT INTO membership (user_id, household_id, role) VALUES (${lit(ids.sam)}, ${lit(ids.household)}, 'member');
    -- Onboarded: no welcome tour, tips or news in the way.
    INSERT INTO user_onboarding (user_id, seen, whats_new_seen, known_until)
      VALUES (${lit(ids.user)}, '{"welcome": 100}', '9999', '9999-12-31');
    INSERT INTO session (id, token_hash, user_id, household_id, provider, expires_at)
      VALUES (${lit(randomUUID())}, '\\x${hash}', ${lit(ids.user)}, ${lit(ids.household)}, 'e2e', now() + interval '1 day');
    INSERT INTO store (id, household_id, name) VALUES (${lit(ids.store)}, ${lit(ids.household)}, 'Corner Grocer');
    INSERT INTO product (id, household_id, name, default_location_kind) VALUES (${lit(ids.milk)}, ${lit(ids.household)}, 'Milk 2%', 'fridge');
    INSERT INTO product_barcode (household_id, product_id, code) VALUES (${lit(ids.household)}, ${lit(ids.milk)}, '00${MILK_CODE}');
    COMMIT;`)
  ids.list = sql(`SELECT id FROM shopping_list WHERE household_id = ${lit(ids.household)}`)
  sql(`INSERT INTO shopping_item (id, household_id, list_id, product_id, text, sort)
    VALUES (${lit(ids.item)}, ${lit(ids.household)}, ${lit(ids.list)}, ${lit(ids.milk)}, 'Milk 2%', 10)`)
  return { ids, token }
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

async function synced(page, timeout = 20_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if ((await outbox(page)).filter((o) => o.status !== 'rejected').length === 0) return true
    await page.waitForTimeout(250)
  }
  return false
}

async function explain(page, error) {
  const dir = process.env.E2E_ARTIFACTS ?? tmpdir()
  mkdirSync(dir, { recursive: true })
  const shot = join(dir, `shopping-mode-${Date.now()}.png`)
  await page.screenshot({ path: shot })
  console.log(
    `  screenshot: ${shot}\n  page text: ${await page.evaluate(() => document.body.textContent)}`,
  )
  throw error
}

const browser = await chromium.launch()
try {
  const { ids, token } = seed()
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
  await page.goto(`${BASE}/more`)
  try {
    // Opt in to presence: off by default.
    const share = page.getByRole('switch', { name: 'Show when I’m shopping' })
    check('presence is off by default', !(await share.isChecked()))
    await share.click()
    await page.getByRole('switch', { name: 'Show when I’m shopping', checked: true }).waitFor()
    check('outbox synced (presence)', await synced(page))
    const shares = sql(
      `SELECT share_shopping_presence FROM membership WHERE user_id = ${lit(ids.user)} AND household_id = ${lit(ids.household)}`,
    )
    check('presence saved on the server', shares === 't', shares)

    await page.goto(`${BASE}/`)
    await page.getByRole('checkbox', { name: 'Check Milk 2%' }).waitFor()

    await page.getByRole('button', { name: /^Start shopping ·/ }).click()
    const picker = page.getByRole('dialog', { name: 'Where are you shopping?' })
    await picker.getByRole('button', { name: 'Corner Grocer' }).click()
    await picker.getByRole('button', { name: 'Start shopping' }).click()
    const header = page.getByRole('region', { name: 'Shopping now' })
    await header.getByText('Corner Grocer').waitFor()
    await header.getByText("Sam can see you're shopping").waitFor()
    check(
      'tab bar hidden in shopping mode',
      !(await page.getByRole('navigation', { name: 'Tabs' }).isVisible()),
    )

    await page.getByRole('button', { name: 'Scan to tick' }).click()
    const field = page.getByLabel('Barcode number')
    // Headless Chromium has no camera, so the typed-code form shows once the camera fails to
    // start; while it is still starting, open the form by hand (the link can vanish under us).
    const type = page.getByRole('button', { name: 'Type the code instead' })
    for (let i = 0; i < 50 && !(await field.isVisible()); i++) {
      if (await type.isVisible()) await type.click({ timeout: 1000 }).catch(() => {})
      await page.waitForTimeout(200)
    }
    await field.fill(MILK_CODE)
    await page.getByRole('button', { name: 'Look up' }).click()
    await page.getByText('On your list').waitFor()
    await page.getByRole('button', { name: '+3 days' }).click()
    await page.getByRole('button', { name: '+3 days', pressed: true }).waitFor()
    await page.keyboard.press('Escape')

    await page.getByRole('region', { name: 'In cart' }).getByText('Milk 2%').waitFor()
    await page.getByRole('button', { name: 'Finish trip' }).click()
    const sheet = page.getByRole('dialog', { name: '1 in your cart' })
    await sheet
      .getByRole('button', { name: /Fridge/ })
      .getByText('Milk 2%')
      .waitFor()
    await sheet.getByRole('button', { name: 'Put away 1' }).click()
    await sheet.waitFor({ state: 'hidden' })
    // Off to the Kitchen with everything put away.
    await page.waitForURL(/\/kitchen/)
    await page.getByText('1 put away in Kitchen', { exact: true }).waitFor()
    check('outbox synced', await synced(page))
    const expiry = sql(`SELECT expires_on::text FROM shopping_item WHERE id = ${lit(ids.item)}`)
    check('the scanned best before was saved on the item', expiry !== '', expiry)

    const trips = rows(
      `SELECT id, store_id, finished_at IS NOT NULL AS done, shared FROM shopping_trip WHERE household_id = ${lit(ids.household)}`,
    )
    check(
      'one finished, shared trip at the store',
      trips.length === 1 && trips[0].done && trips[0].shared && trips[0].store_id === ids.store,
      trips,
    )
    const item = rows(
      `SELECT trip_id, expires_on::text AS expires_on FROM shopping_item WHERE id = ${lit(ids.item)}`,
    )[0]
    check('the tick is in the trip', item?.trip_id === trips[0]?.id, item)
    const purchases = rows(
      `SELECT store_id FROM purchase WHERE household_id = ${lit(ids.household)} AND product_id = ${lit(ids.milk)}`,
    )
    check(
      'purchase recorded at the store',
      purchases.length === 1 && purchases[0].store_id === ids.store,
      purchases,
    )
    const stock = rows(
      `SELECT expires_on::text AS expires_on, expiry_kind, l.kind FROM stock_item s JOIN location l ON l.id = s.location_id
        WHERE s.household_id = ${lit(ids.household)} AND s.product_id = ${lit(ids.milk)} AND s.deleted_at IS NULL`,
    )
    check(
      'stock item has the picked best before, in the fridge',
      stock.length === 1 &&
        stock[0].expires_on === expiry &&
        stock[0].expiry_kind === 'best_before' &&
        stock[0].kind === 'fridge',
      { stock, expiry },
    )
  } catch (e) {
    await explain(page, e)
  }
  await ctx.close()
} finally {
  await browser.close()
}
if (failures.length) {
  console.log(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nall checks passed')
