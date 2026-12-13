import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { v7 } from 'uuid'
import { api, unwrap } from '../../api/client'
import type { components } from '../../api/schema'
import { dispatch } from '../../offline/outbox'

export type PublicRecipe = components['schemas']['PublicRecipe']
export type PublicRecipeSummary = components['schemas']['PublicRecipeSummary']
export type RecipePublicStatus = components['schemas']['RecipePublicStatus']

/** Public recipes ("Community"): REST, online only, not in the replica. */
const listKey = (q: string) => ['public-recipes', 'list', q] as const
const recipeKey = (id: string) => ['public-recipes', 'one', id] as const
const statusKey = (id: string) => ['recipes', id, 'public'] as const

export function usePublicRecipes(q: string) {
  return useQuery({
    queryKey: listKey(q),
    queryFn: () =>
      unwrap(api.GET('/v1/public-recipes', { params: { query: q ? { q } : {} } })).then(
        (r) => r.recipes,
      ),
    placeholderData: (prev) => prev,
  })
}

export function usePublicRecipe(id: string | undefined) {
  return useQuery({
    queryKey: recipeKey(id ?? ''),
    queryFn: () =>
      unwrap(api.GET('/v1/public-recipes/{id}', { params: { path: { id: id ?? '' } } })),
    enabled: !!id,
    retry: false,
  })
}

/** Whether the household's own recipe is public. `enabled` false skips it (unsaved ideas). */
export function useRecipePublic(recipeId: string, enabled = true) {
  return useQuery({
    queryKey: statusKey(recipeId),
    queryFn: () =>
      unwrap(api.GET('/v1/recipes/{id}/public', { params: { path: { id: recipeId } } })),
    enabled,
    retry: false,
  })
}

export function useSetRecipePublic(recipeId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (on: boolean) => {
      const req = { params: { path: { id: recipeId } } }
      return unwrap(
        on ? api.PUT('/v1/recipes/{id}/public', req) : api.DELETE('/v1/recipes/{id}/public', req),
      )
    },
    onSuccess: (st) => {
      qc.setQueryData(statusKey(recipeId), st)
      void qc.invalidateQueries({ queryKey: ['public-recipes'] })
    },
  })
}

/**
 * "Add to my recipes": an independent copy in this household (recipe.create, version 1). The server
 * parses and matches its lines against this kitchen; the author's later edits don't reach it.
 */
export async function addPublicCopy(r: PublicRecipe): Promise<string> {
  const id = v7()
  await dispatch('recipe.create', {
    id,
    versionId: v7(),
    copiedFrom: r.id,
    sourceKind: r.sourceUrl ? 'url' : 'manual',
    sourceUrl: r.sourceUrl ?? null,
    subtitle: r.subtitle ?? null,
    tags: r.tags,
    title: r.title,
    servings: r.servings ?? null,
    totalMinutes: r.totalMinutes ?? null,
    ingredients: r.ingredients,
    steps: r.steps,
    notes: r.notes ?? null,
  })
  return id
}
