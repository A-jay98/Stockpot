import { api, unwrap } from '../../api/client'
import { ApiError } from '../../api/problem'
import type { components } from '../../api/schema'

export type MealRecipeDraft = components['schemas']['MealRecipeDraft']

// The LLM helpers of a typed meal (architecture-meal-planning §9). Only the meal name, key item
// names and what the user typed are sent; every one has a manual path.

export const suggestKeyItems = (name: string) =>
  unwrap(api.POST('/v1/meals/key-items', { body: { name } })).then((r) => r.items)

export const draftRecipes = (body: { name: string; keyItems: string[]; description?: string }) =>
  unwrap(api.POST('/v1/meals/recipes', { body })).then((r) => r.recipes)

/** Why the assistant didn't help, as the start of a sentence the user reads. */
export function whyNot(err: unknown): string {
  if (!(err instanceof ApiError)) return "You're offline."
  return err.code === 'llm_unavailable' ? "AI isn't available right now." : err.message
}
