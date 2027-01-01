import 'fake-indexeddb/auto'
import { screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { db } from '../../../offline/db'
import type { ShoppingItem } from '../../../offline/replica'
import { adminMe, renderApp } from '../../../test-utils'
import { lastMe } from '../../auth/session'
import type { Member } from '../../household/members'
import { ago, onDay, originMeta } from './origin'
import { isNewSince, listSeen } from './seen'
import { addedSince } from './summary'

const me = adminMe.user.id
const sam: Member = { id: 'u-sam', displayName: 'Sam Lee', role: 'member', sharesShopping: false }
const kim: Member = { id: 'u-kim', displayName: 'Kim', role: 'member', sharesShopping: false }
const members = new Map([sam, kim].map((m) => [m.id, m]))
const now = new Date('2026-12-11T18:00:00')

const item = (over: Partial<ShoppingItem> = {}): ShoppingItem => ({
  id: 'i1',
  householdId: 'h',
  createdAt: new Date('2026-12-11T17:00:00').toISOString(),
  updatedAt: '2026-12-11T17:00:00Z',
  rev: 1,
  listId: 'list-1',
  productId: null,
  text: 'Onions',
  qty: null,
  unit: null,
  categoryId: null,
  storeIds: [],
  note: null,
  sort: 10,
  checkedAt: null,
  checkedBy: null,
  stockItemId: null,
  ...over,
})

const ctx = { meId: me, meName: 'AJ', members, recipeTitles: new Map([['r1', 'Shakshuka']]), now }

describe('origin labels', () => {
  test('who added it and when', () => {
    expect(originMeta(item({ addedBy: 'u-sam' }), ctx)).toEqual({
      kind: 'person',
      initials: 'SL',
      text: 'Sam · 1h',
      me: false,
    })
    expect(originMeta(item({ addedBy: me, createdAt: now.toISOString() }), ctx)).toMatchObject({
      initials: 'A',
      text: 'You · just now',
      me: true,
    })
  })

  test('names the connected app that added it', () => {
    expect(originMeta(item({ addedBy: me, addedVia: 'Siri' }), ctx)?.text).toBe(
      'You, with Siri · 1h',
    )
    expect(originMeta(item({ addedBy: 'u-sam', addedVia: 'Hallway screen' }), ctx)?.text).toBe(
      'Sam, with Hallway screen · 1h',
    )
  })

  test('recipe, ran out and low say why instead of who', () => {
    expect(originMeta(item({ origin: 'recipe', recipeId: 'r1', addedBy: me }), ctx)).toEqual({
      kind: 'recipe',
      text: 'For Shakshuka',
    })
    // Synced before the origin column: a recipe id is enough.
    expect(originMeta(item({ recipeId: 'r1' }), ctx)?.kind).toBe('recipe')
    expect(originMeta(item({ origin: 'out', addedBy: me }), ctx)).toEqual({
      kind: 'out',
      text: 'Ran out today',
    })
    expect(originMeta(item({ origin: 'low' }), ctx)).toEqual({
      kind: 'low',
      text: 'Low in kitchen',
    })
  })

  test('nothing to say for old items or unknown members', () => {
    expect(originMeta(item(), ctx)).toBeNull()
    expect(originMeta(item({ addedBy: 'u-gone' }), ctx)).toBeNull()
    // A recipe that's gone falls back to the adder.
    expect(
      originMeta(item({ origin: 'recipe', recipeId: 'r-gone', addedBy: 'u-kim' }), ctx),
    ).toMatchObject({ kind: 'person', text: 'Kim · 1h' })
  })

  test('short times and days', () => {
    const at = (s: string) => new Date(s).toISOString()
    expect(ago(at('2026-12-11T17:55:00'), now)).toBe('5m')
    expect(ago(at('2026-12-10T22:00:00'), now)).toBe('yesterday')
    expect(ago(at('2026-12-08T10:00:00'), now)).toBe('Tue')
    expect(ago(at('2026-11-20T10:00:00'), now)).toBe('Nov 20')
    expect(onDay(at('2026-12-09T10:00:00'), now)).toBe('Wed')
  })
})

describe('new since you looked', () => {
  const seen = new Date('2026-12-11T16:00:00').toISOString()

  test('only other members’ adds after the last look', () => {
    expect(isNewSince(item({ addedBy: 'u-sam' }), seen, me)).toBe(true)
    expect(isNewSince(item({ addedBy: me }), seen, me)).toBe(false)
    expect(
      isNewSince(item({ addedBy: 'u-sam', createdAt: '2026-12-11T10:00:00Z' }), seen, me),
    ).toBe(false)
    // A first look lights nothing up.
    expect(isNewSince(item({ addedBy: 'u-sam' }), null, me)).toBe(false)
  })

  test('the summary names who added how many', () => {
    const one = [item({ id: 'a', addedBy: 'u-sam' }), item({ id: 'b', addedBy: 'u-sam' })]
    expect(addedSince(one, seen, me, members)).toMatchObject({
      text: 'Sam added 2',
      firstId: 'a',
    })
    const two = [...one, item({ id: 'c', addedBy: 'u-kim' })]
    expect(addedSince(two, seen, me, members)?.text).toBe('Sam and Kim added 3')
    // Ticked items and my own adds don't count.
    expect(
      addedSince(
        [item({ addedBy: 'u-sam', checkedAt: now.toISOString() }), item({ addedBy: me })],
        seen,
        me,
        members,
      ),
    ).toBeNull()
  })
})

describe('List screen', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline')
    })
    lastMe.set(adminMe)
    localStorage.setItem(`stockpot.members.${adminMe.activeHouseholdId}`, JSON.stringify([sam]))
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    localStorage.clear()
    await Promise.all(db.tables.map((t) => t.clear()))
  })

  const ready = async () => {
    renderApp('/')
    await waitFor(async () =>
      expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
    )
    await db.shopping_list.put({
      id: 'list-1',
      householdId: 'h',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      rev: 1,
      name: 'Groceries',
      sort: 0,
    })
  }

  test('a new household sees fill-your-kitchen, staples, invite and receipt', async () => {
    await ready()
    expect(await screen.findByRole('region', { name: 'Fill your kitchen' })).toHaveTextContent(
      'Fill your kitchen first',
    )
    expect(screen.getByRole('link', { name: 'Start' })).toHaveAttribute('href', '/kitchen/fill')
    const staples = screen.getByRole('region', { name: 'Nothing on the list' })
    expect(within(staples).getByRole('button', { name: 'Milk' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Invite' })).toHaveAttribute('href', '/admin/users')
    expect(screen.getByRole('link', { name: 'Snap' })).toHaveAttribute(
      'href',
      '/capture?tab=receipt',
    )
  })

  test('rows say who added them, new ones get a dot and the summary counts them', async () => {
    listSeen.set(me, new Date(Date.now() - 2 * 3_600_000).toISOString())
    await ready()
    // Minutes, not hours: no day boundary can turn it into "yesterday".
    const recent = new Date(Date.now() - 30 * 60_000).toISOString()
    await db.shopping_item.bulkPut([
      item({ id: 'n1', text: 'Onions', addedBy: 'u-sam', createdAt: recent }),
      item({ id: 'n2', text: 'Lemons', addedBy: me, createdAt: recent, sort: 20 }),
      item({ id: 'n3', text: 'Eggs', origin: 'low', sort: 30 }),
    ])
    expect(await screen.findByText(/^Sam · \d+m$/)).toBeInTheDocument()
    expect(screen.getByText(/^You · \d+m$/)).toBeInTheDocument()
    expect(screen.getByText('Low in kitchen')).toBeInTheDocument()
    // Only Sam's add is new to me.
    expect(screen.getAllByRole('img', { name: 'New' })).toHaveLength(1)
    expect(screen.getByRole('region', { name: 'Summary' })).toHaveTextContent('Sam added 1')
    // No trips yet: the CTA asks where.
    expect(screen.getByRole('button', { name: /^Start shopping · 3 items/ })).toBeInTheDocument()
  })
})
