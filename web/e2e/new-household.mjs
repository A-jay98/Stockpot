// End-to-end check of a new household's first day (architecture-ux-aplus): the welcome tour, Fill
// your kitchen from the empty List, an item added with +, Start shopping, tick it, Finish trip and
// put it away. The server must end with the filled item and the bought one in the Kitchen, a
// finished trip, and the tour saved as done, so it doesn't come back on the next visit.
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

function seed() {
  const ids = { user: randomUUID(), household: randomUUID() }
  const token = randomUUID() + randomUUID()
  const hash = createHash('sha256').update(token).digest('hex')
  // Only the account and its household: no user_onboarding row, so this is a first visit.
  sql(`BEGIN;
    INSERT INTO app_user (id, display_name, status, system_role) VALUES (${lit(ids.user)}, 'E2E', 'active', 'user');
    INSERT INTO household (id, name, created_by) VALUES (${lit(ids.household)}, 'E2E new home', ${lit(ids.user)});
    INSERT INTO membership (user_id, household_id, role) VALUES (${lit(ids.user)}, ${lit(ids.household)}, 'owner');
    INSERT INTO session (id, token_hash, user_id, household_id, provider, expires_at)
      VALUES (${lit(randomUUID())}, '\\x${hash}', ${lit(ids.user)}, ${lit(ids.household)}, 'e2e', now() + interval '1 day');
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
  const shot = join(dir, `new-household-${Date.now()}.png`)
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
  await page.goto(`${BASE}/`)
  try {
    // First visit: the tour, then the empty List.
    const tour = page.getByRole('dialog', { name: 'Welcome tour' })
    await tour.getByRole('heading', { name: 'Welcome to Stockpot' }).waitFor()
    for (let i = 0; i < 4; i++) await tour.getByRole('button', { name: 'Next' }).click()
    await tour.getByRole('button', { name: 'Get started' }).click()
    await tour.waitFor({ state: 'hidden' })

    await page
      .getByRole('region', { name: 'Fill your kitchen' })
      .getByRole('link', { name: 'Start' })
      .click()
    await page.getByRole('heading', { name: 'Fridge', level: 1 }).waitFor()
    await page.getByRole('button', { name: 'Eggs', exact: true }).click()
    await page.getByRole('button', { name: 'Eggs', pressed: true }).waitFor()
    await page.getByRole('button', { name: 'Next: Freezer' }).click()
    await page.getByRole('button', { name: 'Next: Pantry' }).click()
    await page.getByRole('button', { name: 'Next: Spices & oils' }).click()
    await page.getByRole('button', { name: 'Done · 1 item' }).click()
    await page.getByText('Kitchen filled · 1 item', { exact: true }).waitFor()

    // + follows the tab: Kitchen here, the List on the List.
    const tabs = page.getByRole('navigation', { name: 'Tabs' })
    await tabs.getByRole('button', { name: 'Add to Kitchen' }).waitFor()
    await tabs.getByRole('link', { name: 'List' }).click()
    await tabs.getByRole('button', { name: 'Add to List' }).click()
    const sheet = page.getByRole('dialog', { name: 'Add' })
    await sheet.getByPlaceholder('Type an item').fill('Oat biscuits')
    await sheet.getByRole('button', { name: /New item, exactly as typed/ }).click()
    await sheet.getByText('Added to List: Oat biscuits').waitFor()
    await sheet.getByRole('button', { name: 'Done' }).click()
    await sheet.waitFor({ state: 'hidden' })

    await page.getByRole('button', { name: /^Start shopping/ }).click()
    // No stores yet: "Any store" is picked.
    const picker = page.getByRole('dialog', { name: 'Where are you shopping?' })
    await picker.getByRole('button', { name: 'Start shopping' }).click()
    await page.getByRole('region', { name: 'Shopping now' }).waitFor()
    await page.getByRole('checkbox', { name: 'Check Oat biscuits' }).click()
    await page.getByRole('region', { name: 'In cart' }).getByText('Oat biscuits').waitFor()
    await page.getByRole('button', { name: 'Finish trip' }).click()
    const finish = page.getByRole('dialog', { name: '1 in your cart' })
    await finish.getByRole('button', { name: 'Put away 1' }).click()
    await finish.waitFor({ state: 'hidden' })
    await page.waitForURL(/\/kitchen/)
    await page.getByText('1 put away in Kitchen', { exact: true }).waitFor()
    check('outbox synced', await synced(page))

    const stock = rows(
      `SELECT p.name FROM stock_item s JOIN product p ON p.id = s.product_id
        WHERE s.household_id = ${lit(ids.household)} AND s.deleted_at IS NULL ORDER BY p.name`,
    ).map((s) => (s.name === 'Eggs' ? 'Egg' : s.name)) // the label itself before the catalog synced
    check(
      'the filled and the bought item are in the Kitchen',
      JSON.stringify(stock) === JSON.stringify(['Egg', 'Oat biscuits']),
      stock,
    )
    const trips = rows(
      `SELECT finished_at IS NOT NULL AS done FROM shopping_trip WHERE household_id = ${lit(ids.household)}`,
    )
    check('one finished trip', trips.length === 1 && trips[0].done, trips)

    await page.goto(`${BASE}/`)
    await page.getByRole('region', { name: 'Nothing on the list' }).waitFor()
    check('the tour does not come back', !(await tour.isVisible()))
    const seen = sql(
      `SELECT seen->>'welcome' FROM user_onboarding WHERE user_id = ${lit(ids.user)}`,
    )
    check('the tour is saved as done', Number(seen) >= 1, seen)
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
