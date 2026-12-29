import { describe, expect, test } from 'vitest'
import type { CatalogueItem } from '../../recipes/catalogue'
import { autoPlan } from './auto'
import { day, entry, NOW } from './fixtures'
import type { Candidate } from './rank'
import { shortlist } from './shortlist'
import { emptyWorld } from './world'

const mine = (id: string, more: Partial<Candidate> = {}): Candidate => ({
  source: 'mine',
  id,
  title: id,
  lines: [],
  ...more,
})
const discover = (id: string): Candidate => ({ ...mine(id), source: 'discover' })
const dinners = [0, 1, 2, 3, 4, 5].map((n) => ({ date: day(n), slot: 'dinner' as const }))
const candidates = [
  mine('Curry'),
  mine('Soup'),
  mine('Stew'),
  mine('Tacos'),
  mine('Pancakes'),
  discover('Ramen'),
  discover('Paella'),
]
const run = (more: Partial<Parameters<typeof autoPlan>[0]> = {}) =>
  autoPlan({ slots: dinners, world: emptyWorld(), candidates, now: NOW, ...more })

describe('autoPlan', () => {
  test('the same input gives the same plan, with leftovers between cooks', () => {
    const drafts = run()
    expect(run()).toEqual(drafts)
    expect(drafts.map((d) => d.date)).toEqual([day(0), day(2), day(4)])
  })

  test('one new recipe, as the second dinner, and never a breakfast', () => {
    for (let skip = 0; skip < 6; skip += 2) {
      const drafts = run({ skip })
      expect(drafts.filter((d) => d.candidate.source === 'discover')).toEqual([drafts[1]])
      expect(drafts.map((d) => d.title)).not.toContain('Pancakes')
      expect(new Set(drafts.map((d) => d.title)).size).toBe(drafts.length)
    }
  })

  test('a new recipe too long for the weekday is not forced in', () => {
    const slow = { ...discover('Ramen'), minutes: 90 }
    const drafts = run({ candidates: [mine('Curry'), mine('Soup'), mine('Stew'), slow] })
    // day(2) is a Thursday.
    expect(drafts[1]?.title).not.toBe('Ramen')
  })

  test('kept drafts stay through a reshuffle and planned slots are left alone', () => {
    const world = { ...emptyWorld(), entries: [entry('a', 0, { title: 'Roast', span: 2 })] }
    const first = run({ world })
    expect(first.map((d) => d.date)).toEqual([day(2), day(4)])
    const kept = [first[0]!]
    const next = run({ world, kept, skip: 1 })
    expect(next[0]).toBe(kept[0])
    expect(next.map((d) => d.date)).toEqual([day(2), day(4)])
  })
})

test('shortlist: unsaved dinners, most in the Kitchen first', () => {
  const item = (title: string, have: number, category = '') =>
    ({ id: title, title, have, total: 4, category, tags: [], pageUrl: title }) as never
  const all: CatalogueItem[] = [
    item('Saved', 4),
    item('Cake', 4, 'Dessert'),
    item('Pancakes', 4, 'Breakfast'),
    item('Stew', 1),
    item('Ramen', 3),
  ]
  expect(shortlist(all, new Set(['Saved'])).map((r) => r.title)).toEqual(['Ramen', 'Stew'])
})
