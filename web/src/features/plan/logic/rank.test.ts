import { describe, expect, it } from 'vitest'
import type { PlanSlot } from '../../../offline/replica'
import { autoPlan } from './auto'
import { day, entry, line, meal, NOW, type Parts, recipe, session, stock, world } from './fixtures'
import { type Candidate, ownCandidates, rankFor } from './rank'

const tue = { date: day(0), slot: 'dinner' as PlanSlot }
const c = (id: string, more: Partial<Candidate> = {}): Candidate => ({
  source: 'mine',
  id,
  title: id,
  lines: [],
  ...more,
})
const needs = (id: string, ...names: string[]) => c(id, { lines: names.map((n) => line(n, '1')) })

const rank = (cands: Candidate[], p: Parts = {}, at = tue) => rankFor(at, cands, world(p), NOW)
const order = (...args: Parameters<typeof rank>) => rank(...args).map((r) => r.candidate.id)
const score = (x: Candidate, p: Parts = {}, at = tue) => rank([x], p, at)[0]?.score as number

describe('ranking', () => {
  it('scores by the share of lines missing', () => {
    expect(score(needs('a', 'x', 'y'), { stock: [stock('s', 'x', '5')] })).toBe(0.5)
  })

  it('adds for food that expires within 3 days of the date', () => {
    const at = (n: number) => ({ stock: [stock('s', 'x', '5', { expiresOn: day(n) })] })
    expect(score(needs('a', 'x'), at(3))).toBe(1.5)
    expect(score(needs('a', 'x'), at(4))).toBe(1)
  })

  it.each<[string, Partial<Candidate>, number]>([
    ['cooked in the last 14 days', { lastCookedAt: day(-13) }, 0.6],
    ['cooked longer ago', { lastCookedAt: day(-14) }, 1],
    ['from All recipes', { source: 'discover' }, 0.85],
    ['too long on a weekday', { minutes: 46 }, -1],
    ['within the limit', { minutes: 45 }, 1],
    ['does not suit the slot', { title: 'Pancakes' }, -2],
  ])('%s', (_, more, want) => {
    expect(score(c('a', more))).toBeCloseTo(want)
  })

  it('has no time limit on Friday', () => {
    expect(score(c('a', { minutes: 90 }), {}, { date: day(3), slot: 'dinner' })).toBe(1)
  })

  it('leaves out what is planned, except at breakfast', () => {
    const p = { entries: [entry('e', 1, { recipeId: 'a' })] }
    expect(order([c('a'), c('b')], p)).toEqual(['b'])
    expect(order([c('a'), c('b')], p, { date: day(0), slot: 'breakfast' })).toHaveLength(2)
  })

  it('leaves out what is planned before the slot too', () => {
    const p = { entries: [entry('e', 1, { recipeId: 'a' })] }
    expect(order([c('a'), c('b')], p, { date: day(3), slot: 'dinner' })).toEqual(['b'])
  })

  it('knows where something was eaten before, through its meal too', () => {
    const pancakes = c('r', { title: 'Pancakes' })
    const p: Parts = {
      meals: [meal('m', [], 'r')],
      recipes: [recipe('r', [])],
      entries: [entry('e', -7, { mealId: 'm' })],
      sessions: [session('s', 'e', day(-7))],
    }
    expect(score(pancakes, p)).toBe(1)
    const drafts = autoPlan({ slots: [tue], world: world(p), candidates: [pancakes], now: NOW })
    expect(drafts.map((d) => d.candidate.id)).toEqual(['r'])
  })

  it('counts what earlier cooks leave', () => {
    const p: Parts = {
      recipes: [recipe('r', [line('x', '2')])],
      entries: [entry('e', 0, { recipeId: 'r' })],
      stock: [stock('s', 'x', '1')],
    }
    expect(score(needs('a', 'x'), p, { date: day(1), slot: 'dinner' })).toBe(0)
  })

  it.each<[string, Candidate, Parts, string[]]>([
    ['nothing', needs('a', 'x'), { stock: [stock('s', 'x', '5')] }, ['Nothing to buy']],
    ['one or two', needs('a', 'feta', 'pasta'), {}, ['Needs feta and pasta']],
    ['more', needs('a', 'p', 'q', 'r', 's'), {}, ['Needs 4 things']],
    ['a name', c('a'), {}, ['Just a name']],
    ['long ago', c('a', { lastCookedAt: day(-35) }), {}, ['Just a name', 'Not cooked for 5 weeks']],
    [
      'two at most',
      c('a', { source: 'discover', lines: [line('spinach', '1')], lastCookedAt: day(-35) }),
      { stock: [stock('s', 'spinach', '1', { expiresOn: day(1) })] },
      ['New from All recipes', 'Uses up spinach'],
    ],
    [
      'ingredients unknown',
      c('a', { source: 'discover', lines: undefined }),
      {},
      ['New from All recipes'],
    ],
  ])('says why: %s', (_, x, p, want) => {
    expect(rank([x], p)[0]?.reasons).toEqual(want)
  })

  it('offers own recipes and meals, not forgotten names', () => {
    const w = world({
      recipes: [recipe('r', []), recipe('unsaved', [], { saved: false })],
      meals: [
        meal('keys', ['x']),
        meal('linked', [], 'r'),
        meal('old'),
        meal('cooked'),
        meal('planned'),
      ],
      sessions: [{ ...session('s', 'e', day(-30)), mealId: 'cooked' } as never],
      entries: [entry('e2', -30, { mealId: 'planned' })],
    })
    expect(ownCandidates(w).map((x) => x.id)).toEqual(['r', 'keys', 'cooked', 'planned'])
  })
})

describe('plan it for me', () => {
  const slots = [0, 1, 2, 3].map((n) => ({ date: day(n), slot: 'dinner' as PlanSlot }))
  const run = (candidates: Candidate[], p: Parts = {}, more = {}) =>
    autoPlan({ slots, world: world(p), candidates, now: NOW, ...more }).map(
      (d) => `${d.date.slice(8)} ${d.candidate.id}`,
    )

  it('lets a draft’s leftovers fill the next night', () => {
    expect(run([c('a'), c('b'), c('d')])).toEqual(['10 a', '12 b'])
  })

  it('skips filled slots', () => {
    const p = { entries: [entry('e', 0, { kind: 'note', noteKind: 'takeaway' })] }
    expect(run([c('a'), c('b')], p)).toEqual(['11 a', '13 b'])
  })

  it('takes the next choice on reshuffle, cycling through four', () => {
    const all = ['a', 'b', 'd', 'e', 'f'].map((id) => c(id))
    const first = (skip: number) => run(all, {}, { skip })[0]
    expect([0, 1, 3, 4].map(first)).toEqual(['10 a', '10 b', '10 e', '10 a'])
  })

  it('keeps the kept drafts', () => {
    const all = [c('a'), c('b'), c('d')]
    const w = world()
    const [kept] = autoPlan({ slots, world: w, candidates: all, now: NOW })
    const next = autoPlan({
      slots,
      world: w,
      candidates: all,
      now: NOW,
      skip: 1,
      kept: [kept as never],
    })
    expect(next.map((d) => d.candidate.id)).toEqual(['a', 'd'])
  })

  it('takes one All recipes dish at most, for dinner only', () => {
    const news = [c('n1', { source: 'discover' }), c('n2', { source: 'discover' })]
    expect(run(news)).toEqual(['10 n1'])
    expect(
      autoPlan({
        slots: [{ date: day(0), slot: 'lunch' }],
        world: world(),
        candidates: news,
        now: NOW,
      }),
    ).toEqual([])
  })

  it('leaves out what does not suit and slots that are over', () => {
    expect(run([c('Pancakes')])).toEqual([])
    const breakfast = { date: day(0), slot: 'breakfast' as PlanSlot }
    const late = new Date(2026, 2, 10, 12)
    expect(
      autoPlan({ slots: [breakfast], world: world(), candidates: [c('Oats')], now: late }),
    ).toEqual([])
  })
})
