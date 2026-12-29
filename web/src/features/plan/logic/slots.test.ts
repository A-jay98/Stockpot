import { describe, expect, it } from 'vitest'
import { day, entry, NOW } from './fixtures'
import { compareEntries, nextBoundary, slotKey, slotOver, visibleSlots } from './slots'

const at = (h: number, m = 0) => new Date(2026, 2, 10, h, m)

describe('slot order', () => {
  it('sorts by date, then meal, then when it was planned', () => {
    const list = [
      entry('later', 0, { createdAt: '2026-03-02T00:00:00Z' }),
      entry('tomorrow', 1, {}, 'breakfast'),
      entry('earlier', 0),
      entry('lunch', 0, {}, 'lunch'),
      entry('breakfast', 0, {}, 'breakfast'),
    ]
    expect(list.sort(compareEntries).map((e) => e.id)).toEqual([
      'breakfast',
      'lunch',
      'earlier',
      'later',
      'tomorrow',
    ])
  })
})

describe('when a slot is over', () => {
  it.each([
    [0, 'breakfast', at(10, 59), false],
    [0, 'breakfast', at(11), true],
    [0, 'lunch', at(14, 59), false],
    [0, 'lunch', at(15), true],
    [0, 'dinner', at(23, 59), false],
    [-1, 'dinner', at(0), true],
    [1, 'breakfast', at(23), false],
  ] as const)('day %i %s at %s: %s', (offset, slot, now, over) => {
    expect(slotOver(day(offset), slot, now)).toBe(over)
  })

  it.each([
    [NOW, 11],
    [at(11), 15],
    [at(15), 24],
  ])('next boundary after %s is hour %i', (now, hour) => {
    expect(nextBoundary(now)).toEqual(new Date(2026, 2, 10, hour))
  })
})

describe('visible rows', () => {
  const slots = new Map([
    [slotKey(day(0), 'breakfast'), { entries: [entry('a', 0, {}, 'breakfast')] }],
    [slotKey(day(1), 'lunch'), { entries: [], leftoverOf: entry('b', 0) }],
    [slotKey(day(2), 'lunch'), { entries: [] }],
  ])
  it.each([
    [0, 'quiet', ['breakfast', 'dinner']],
    [1, 'quiet', ['lunch', 'dinner']],
    [2, 'quiet', ['dinner']],
    [2, 'all', ['breakfast', 'lunch', 'dinner']],
  ] as const)('day %i %s', (offset, mode, want) => {
    expect(visibleSlots(day(offset), { slots }, mode)).toEqual(want)
  })
})
