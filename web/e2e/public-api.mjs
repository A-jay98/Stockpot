// End-to-end check of the public API (architecture-public-api §11): an admin switches it on and
// links the Siri Shortcut, makes Siri's key in the app, and that key adds dictated items through
// /api/public. They must show on the List with the key's name, the key must do nothing else, and
// it must stop the moment it is revoked.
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
const SHORTCUT = 'https://www.icloud.com/shortcuts/e2e-sample'

const sql = (q) =>
  execFileSync('psql', [DB, '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim()
const lit = (s) => `'${String(s).replaceAll("'", "''")}'`

function seed() {
  const user = randomUUID()
  const household = randomUUID()
  const token = randomUUID() + randomUUID()
  const hash = createHash('sha256').update(token).digest('hex')
  sql(`BEGIN;
    INSERT INTO app_user (id, display_name, status, system_role) VALUES (${lit(user)}, 'E2E', 'active', 'admin');
    INSERT INTO household (id, name, created_by) VALUES (${lit(household)}, 'E2E home', ${lit(user)});
    INSERT INTO membership (user_id, household_id, role) VALUES (${lit(user)}, ${lit(household)}, 'owner');
    INSERT INTO user_onboarding (user_id, seen, whats_new_seen, known_until)
      VALUES (${lit(user)}, '{"welcome": 100}', '9999', '9999-12-31');
    INSERT INTO session (id, token_hash, user_id, household_id, provider, expires_at)
      VALUES (${lit(randomUUID())}, '\\x${hash}', ${lit(user)}, ${lit(household)}, 'e2e', now() + interval '1 day');
    COMMIT;`)
  return { household, token }
}

const failures = []
const check = (name, ok, detail) => {
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`,
  )
  if (!ok) failures.push(name)
}

/** A call as the Shortcut makes it: no cookie, no browser. */
async function call(key, method, path, body) {
  const res = await fetch(`${BASE}/api/public/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => undefined) }
}

const browser = await chromium.launch()
try {
  const { household, token } = seed()
  const ctx = await browser.newContext({
    ...devices['Pixel 7'],
    permissions: ['clipboard-read', 'clipboard-write'],
  })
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
  try {
    await page.goto(`${BASE}/admin/api`)
    const on = page.getByRole('switch', { name: 'Public API' })
    await on.waitFor()
    if (!(await on.isChecked())) await on.click()
    await page.getByRole('switch', { name: 'Public API', checked: true }).waitFor()
    const link = page.getByRole('textbox', { name: /Shortcut/ })
    await link.fill(SHORTCUT)
    await link.press('Enter')

    await page.goto(`${BASE}/settings/apps`)
    await page.getByRole('link', { name: /Add with Siri/ }).click()
    const shortcut = await page
      .getByRole('link', { name: 'Open in Shortcuts' })
      .getAttribute('href')
    check('the page links the Shortcut', shortcut === SHORTCUT, shortcut)
    await page.getByRole('button', { name: 'Make and copy key' }).click()
    await page.getByText('Key copied', { exact: true }).waitFor()
    const key = await page.evaluate(() => navigator.clipboard.readText())
    check('the key is on the clipboard', key.startsWith('stockpot_key_'))
    check('and not on the page', !(await page.content()).includes(key))

    const first = await call(key, 'POST', '/list/items', { text: 'milk' })
    check('the key adds one item', first.body?.say === 'Added milk.', first)
    const more = await call(key, 'POST', '/list/items', { text: 'Milk, eggs and bread' })
    check(
      'and says what was there already',
      more.body?.say === 'Added eggs and bread. Milk was already on the list.',
      more,
    )
    const read = await call(key, 'GET', '/list')
    check(
      'it can’t read the List',
      read.status === 403 && read.body?.code === 'insufficient_scope',
      read,
    )
    const app = await fetch(`${BASE}/api/v1/me`, { headers: { Authorization: `Bearer ${key}` } })
    check('it can’t use the app’s own API', app.status === 401, app.status)

    await page.goto(`${BASE}/`)
    for (const name of ['Milk', 'Eggs', 'Bread'])
      await page.getByRole('checkbox', { name: `Check ${name}`, exact: true }).waitFor()
    const origins = await page.getByText(/^You, with Siri/).count()
    check('each shows it came with Siri', origins === 3, origins)
    const items = sql(
      `SELECT string_agg(DISTINCT added_via, ',') || count(*) FROM shopping_item WHERE household_id = ${lit(household)}`,
    )
    check('the server keeps the name', items === 'Siri3', items)

    await page.goto(`${BASE}/settings/apps`)
    await page.getByRole('link', { name: /^Siri/ }).click()
    await page.getByRole('button', { name: 'Revoke key' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Revoke key' }).click()
    await page.getByText('Key revoked', { exact: true }).waitFor()
    const after = await call(key, 'POST', '/list/items', { text: 'butter' })
    check(
      'a revoked key stops at once, and says so',
      after.status === 401 && /no longer works/.test(after.body?.say),
      after,
    )
    const left = sql(`SELECT count(*) FROM shopping_item WHERE household_id = ${lit(household)}`)
    check('nothing was added with it', left === '3', left)
    const leaked = sql(
      `SELECT (SELECT count(*) FROM audit_event WHERE audit_event::text LIKE ${lit(`%${key}%`)})
            + (SELECT count(*) FROM access_log WHERE access_log::text LIKE ${lit(`%${key}%`)})`,
    )
    check('the key is in no log', leaked === '0', leaked)
  } catch (e) {
    const dir = process.env.E2E_ARTIFACTS ?? tmpdir()
    mkdirSync(dir, { recursive: true })
    const shot = join(dir, `public-api-${Date.now()}.png`)
    await page.screenshot({ path: shot })
    console.log(`  screenshot: ${shot}\n  url: ${page.url()}`)
    throw e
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
