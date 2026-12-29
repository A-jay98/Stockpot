import { describe, expect, it } from 'vitest'
import type { PlanSlot } from '../../../offline/replica'
import { type Suitable, suits } from './suits'

const fits = (x: Suitable, history?: PlanSlot[]) =>
  (['breakfast', 'lunch', 'dinner'] as PlanSlot[]).filter((s) => suits(x, s, new Set(history)))

describe('suits', () => {
  it.each<[Suitable, PlanSlot[]]>([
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
