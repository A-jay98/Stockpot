import 'fake-indexeddb/auto'
import { screen, waitFor } from '@testing-library/react'
import { Dexie } from 'dexie'
import { afterEach, expect, test } from 'vitest'
import { StockpotDB } from '../../offline/db'
import { dispatch, pendingCommands } from '../../offline/outbox'
import { applyReducer } from '../../offline/reducers'
import { adminMe, renderApp } from '../../test-utils'
import { mealId } from './keys'
import './commands'

const household = '0190a1b2-0000-7000-8000-0000000000a1'
const db = new StockpotDB('plan-test')

afterEach(async () => {
  await db.delete()
  await db.open()
})

const run: typeof dispatch = async (type, payload, database = db) => {
  await database.meta.put({ key: 'sync.household', value: household })
  return dispatch(type, payload, database)
}

/** Applies the whole outbox again, as after a pull that touched none of its rows. */
async function replay() {
  for (const c of await pendingCommands(db)) await applyReducer(db, c.type, c.payload, c.clientTime)
}

const add = (id: string, date: string, extra: object = {}) =>
  run('plan.entry.add', {
    id,
    date,
    slot: 'dinner',
    kind: 'cook',
    title: id,
    recipeId: `r-${id}`,
    span: 2,
    people: 2,
    ...extra,
  })

const where = async (id: string) => {
  const e = await db.plan_entry.get(id)
  return e && `${e.date} ${e.slot}`
}

test('a meal and its key items', async () => {
  const id = mealId(household, 'mac and cheese')
  await run('meal.create', { id, name: ' mac and cheese', keyItems: [{ id: 'a', name: 'Pasta' }] })
  await run('meal.create', { id, name: 'Other' })
  await run('meal.item.add', { mealId: id, item: { id: 'b', name: 'Cheddar', productId: 'p' } })
  await run('meal.item.add', { mealId: id, item: { id: 'a', name: 'Macaroni' } })
  await run('meal.set_recipe', { mealId: id, recipeId: 'r' })
  await replay()
  expect(await db.meal.get(id)).toMatchObject({
    name: 'Mac and cheese',
    recipeId: 'r',
    householdId: household,
    keyItems: [
      { id: 'a', name: 'Macaroni' },
      { id: 'b', name: 'Cheddar', product_id: 'p' },
    ],
  })
  await run('meal.item.remove', { mealId: id, itemId: 'a' })
  expect((await db.meal.get(id))?.keyItems).toHaveLength(1)
})

test('notes cover one meal', async () => {
  await run('plan.entry.add', {
    id: 'n',
    date: '2026-12-29',
    slot: 'lunch',
    kind: 'note',
    noteKind: 'takeaway',
    title: 'Takeaway',
    span: 3,
    people: 2,
    leftoverSlot: 'dinner',
  })
  expect(await db.plan_entry.get('n')).toMatchObject({
    span: 1,
    leftoverSlot: null,
    mealId: null,
    recipeId: null,
  })
})

test('update merges key states, and a swap clears them', async () => {
  await add('e', '2026-12-29')
  await run('plan.entry.update', { id: 'e', keyState: { a: 'have', b: 'need' } })
  await run('plan.entry.update', {
    id: 'e',
    keyState: { a: null },
    people: 4,
    leftoverSlot: 'lunch',
  })
  expect(await db.plan_entry.get('e')).toMatchObject({
    keyState: { b: 'need' },
    people: 4,
    leftoverSlot: 'lunch',
  })
  await run('plan.entry.update', { id: 'e', mealId: 'm', title: 'Soup', leftoverSlot: null })
  await replay()
  expect(await db.plan_entry.get('e')).toMatchObject({
    mealId: 'm',
    recipeId: null,
    title: 'Soup',
    keyState: {},
    leftoverSlot: null,
  })
})

test('replaying a key tap and then the swap leaves no stale state', async () => {
  await add('e', '2026-12-29')
  await run('plan.entry.update', { id: 'e', keyState: { a: 'have' } })
  await run('plan.entry.update', { id: 'e', mealId: 'm', title: 'Soup' })
  await replay()
  expect((await db.plan_entry.get('e'))?.keyState).toEqual({})
})

test('a move with a swap trades places, however often it is replayed', async () => {
  await add('a', '2026-12-29')
  await add('b', '2026-12-30')
  await run('plan.entry.move', { id: 'a', date: '2026-12-30', slot: 'dinner', swapId: 'b' })
  await replay()
  await replay()
  expect([await where('a'), await where('b')]).toEqual(['2026-12-30 dinner', '2026-12-29 dinner'])
  await new Promise((r) => setTimeout(r, 2))
  await run('plan.entry.move', { id: 'a', date: '2026-12-31', slot: 'lunch' })
  await replay()
  expect([await where('a'), await where('b')]).toEqual(['2026-12-31 lunch', '2026-12-29 dinner'])
})

test('a swap still lands when a pull overwrote only one of the two rows', async () => {
  await add('a', '2026-12-29')
  await add('b', '2026-12-30')
  const before = await db.plan_entry.get('b')
  await run('plan.entry.move', { id: 'a', date: '2026-12-30', slot: 'dinner', swapId: 'b' })
  if (before) await db.plan_entry.put(before)
  await replay()
  expect([await where('a'), await where('b')]).toEqual(['2026-12-30 dinner', '2026-12-29 dinner'])
})

test('remove, then add again under the same id (Undo)', async () => {
  await add('a', '2026-12-29')
  await run('plan.entry.remove', { id: 'a' })
  await run('plan.entry.remove', { id: 'a' })
  expect(await db.plan_entry.get('a')).toBeUndefined()
  await add('a', '2026-12-29')
  await replay()
  expect(await where('a')).toBe('2026-12-29 dinner')
})

test('preferences start from the defaults', async () => {
  await run('plan.prefs.set', { people: 3 })
  await run('plan.prefs.set', { weekdayMaxMinutes: null })
  expect(await db.plan_pref.get(household)).toMatchObject({
    people: 3,
    dinnerSpan: 2,
    weekdayMaxMinutes: null,
  })
})

test('an existing local database upgrades without losing its outbox', async () => {
  const old = new Dexie('plan-upgrade')
  old.version(5).stores({
    meta: '&key',
    outbox: '++seq, &id, status',
    cook_session: 'id, recipeId, cookedOn',
  })
  await old.table('outbox').add({ id: 'c1', status: 'pending', type: 'recipe.delete' })
  await old.table('meta').put({ key: 'sync.rev', value: 42 })
  old.close()

  const upgraded = new StockpotDB('plan-upgrade')
  expect(await upgraded.outbox.count()).toBe(1)
  expect(await upgraded.meta.get('sync.rev')).toBeUndefined()
  expect(await upgraded.plan_entry.count()).toBe(0)
  await upgraded.delete()
})

test('the plan routes go to Cook while meal planning is off', async () => {
  const off = renderApp('/cook/plan')
  await waitFor(() => expect(off.router.state.location.pathname).toBe('/cook'))
  off.unmount()
  const on = renderApp('/cook/plan', { me: { ...adminMe, mealPlanning: true } })
  await screen.findByRole('navigation', { name: /main/i }).catch(() => {})
  expect(on.router.state.location.pathname).toBe('/cook/plan')
})
