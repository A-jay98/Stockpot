// End-to-end check of Fill your kitchen (architecture-ux-aplus §5): open it from the empty
// Kitchen, tap two quick adds on the Fridge shelf (one tapped off again), scan a known pack
// (typed into the scanner's manual field), walk to the last shelf and press Done. The server must
// end with exactly the kept items, each on its shelf's place, as "Some".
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

const JAM_CODE = '068700115202' // printed on the pack; stored as GTIN-14

function seed() {
  const ids = { user: randomUUID(), household: randomUUID(), jam: randomUUID() }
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
    INSERT INTO product (id, household_id, name) VALUES (${lit(ids.jam)}, ${lit(ids.household)}, 'Strawberry jam');
    INSERT INTO product_barcode (household_id, product_id, code) VALUES (${lit(ids.household)}, ${lit(ids.jam)}, '00${JAM_CODE}');
    COMMIT;`)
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
  const shot = join(dir, `fill-kitchen-${Date.now()}.png`)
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
  await page.goto(`${BASE}/kitchen`)
  try {
    await page.getByRole('link', { name: 'Fill your kitchen' }).click()
    await page.getByRole('heading', { name: 'Fridge', level: 1 }).waitFor()

    await page.getByRole('button', { name: 'Eggs', exact: true }).click()
    await page.getByRole('button', { name: 'Eggs', pressed: true }).waitFor()
    await page.getByRole('button', { name: 'Milk', exact: true }).click()
    await page.getByRole('button', { name: 'Milk', pressed: true }).click() // tapped off again
    await page.getByRole('button', { name: 'Milk', pressed: false }).waitFor()

    await page.getByRole('button', { name: /^Scan barcodes/ }).click()
    const scanner = page.getByRole('dialog', { name: 'Scanning into Fridge' })
    const field = scanner.getByLabel('Barcode number')
    // Headless Chromium has no camera, so the typed-code form shows once the camera fails to
    // start; while it is still starting, open the form by hand (the link can vanish under us).
    const type = scanner.getByRole('button', { name: 'Type the code instead' })
    for (let i = 0; i < 50 && !(await field.isVisible()); i++) {
      if (await type.isVisible()) await type.click({ timeout: 1000 }).catch(() => {})
      await page.waitForTimeout(200)
    }
    await field.fill(JAM_CODE)
    await scanner.getByRole('button', { name: 'Look up' }).click()
    await scanner.getByRole('region', { name: 'Last scan' }).getByText('Strawberry jam').waitFor()
    await scanner.getByRole('button', { name: 'Done · 1' }).click()
    await page.getByRole('list', { name: 'Scanned' }).getByText('Strawberry jam').waitFor()

    await page.getByRole('button', { name: 'Next: Freezer' }).click()
    await page.getByRole('button', { name: 'Ice cream', exact: true }).click()
    await page.getByRole('button', { name: 'Next: Pantry' }).click()
    await page.getByRole('button', { name: 'Next: Spices & oils' }).click()
    await page.getByRole('button', { name: 'Done · 3 items' }).click()
    await page.getByText('Kitchen filled · 3 items', { exact: true }).waitFor()
    await page.getByRole('region', { name: 'Fridge' }).getByText('Strawberry jam').waitFor()
    check('outbox synced', await synced(page))

    const stock = rows(
      `SELECT p.name, l.kind, s.amount_kind, s.level FROM stock_item s
         JOIN product p ON p.id = s.product_id JOIN location l ON l.id = s.location_id
        WHERE s.household_id = ${lit(ids.household)} AND s.deleted_at IS NULL ORDER BY p.name`,
    )
    check(
      'kept items are in the Kitchen on their shelves, as Some',
      // The Eggs tile adds the catalog's Egg (or the label itself before the catalog has synced).
      JSON.stringify(
        stock.map((s) => [s.name === 'Eggs' ? 'Egg' : s.name, s.kind, s.amount_kind, s.level]),
      ) ===
        JSON.stringify([
          ['Egg', 'fridge', 'level', 'full'],
          ['Ice cream', 'freezer', 'level', 'full'],
          ['Strawberry jam', 'fridge', 'level', 'full'],
        ]),
      stock,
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
