import { describe, expect, it } from 'vitest'
import { suits, type Suitable } from './suits'
import type { Slot } from './types'

const fits = (x: Suitable, history?: Slot[]) =>
  (['breakfast', 'lunch', 'dinner'] as Slot[]).filter((s) => suits(x, s, new Set(history)))

describe('suits', () => {
  it.each<[Suitable, Slot[]]>([
    [{ title: 'Pancakes' }, ['breakfast']],
    [{ title: 'Overnight oats' }, ['breakfast']],
    [{ title: 'Eggs', tags: ['Breakfast'] }, ['breakfast']],
    [{ title: 'Shakshuka', category: 'Brunch' }, ['breakfast', 'lunch']],
    [{ title: 'Trifle', category: 'Dessert' }, []],
    [{ title: 'Green sauce' }, []],
    [{ title: 'Fries', tags: ['side'] }, []],
    [{ title: 'Pasta with tomato sauce' }, ['lunch', 'dinner']],
    [{ title: 'Goat curry' }, ['lunch', 'dinner']],
  ])('%o', (x, want) => {
    expect(fits(x)).toEqual(want)
  })

  it('fits a slot it was in before', () => {
    expect(fits({ title: 'Pancakes' }, ['dinner'])).toEqual(['breakfast', 'dinner'])
  })
})
