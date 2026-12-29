import { expect, test } from 'vitest'
import type { Ingredient, Product } from '../../offline/replica'
import { MATCHING_FOR_MS, matchState } from './match'

const ADDED = '2026-12-29T05:40:00Z'
const pigs = {
  name: 'Pigs in a blanket',
  createdAt: ADDED,
  ingredientId: null,
  extraIngredientIds: [] as string[],
  matchSource: 'none',
  matchConfidence: null,
  enrichState: 'pending',
} as Product
const corn = { id: 'corn', name: 'Corn' } as Ingredient
const ingredients = new Map([['corn', corn]])
const after = (ms: number) => Date.parse(ADDED) + ms

// Regression: a name the background job never got an answer for said "Matching…" for days.
test('a pending name stops reading as matching after an hour', () => {
  expect(matchState(pigs, ingredients, after(60_000)).kind).toBe('checking')
  expect(matchState(pigs, ingredients, after(MATCHING_FOR_MS)).kind).toBe('unmatched')
})

test('an overdue guess is asked about instead', () => {
  const dogs = { ...pigs, ingredientId: 'corn', matchSource: 'rule', matchConfidence: 0.8 } as const
  expect(matchState(dogs, ingredients, after(60_000)).kind).toBe('checking')
  expect(matchState(dogs, ingredients, after(MATCHING_FOR_MS)).kind).toBe('confirm')
})

test('a late answer still counts', () => {
  const late = {
    ...pigs,
    ingredientId: 'corn',
    matchSource: 'llm',
    matchConfidence: 0.95,
    enrichState: 'done',
  } as const
  expect(matchState(late, ingredients, after(MATCHING_FOR_MS * 48)).kind).toBe('matched')
})
