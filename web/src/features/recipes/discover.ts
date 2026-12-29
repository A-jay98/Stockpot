import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLiveQuery } from 'dexie-react-hooks'
import { v7 } from 'uuid'
import { api, unwrap } from '../../api/client'
import type { components } from '../../api/schema'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'

export type DiscoverSummary = components['schemas']['DiscoverSummary']
export type DiscoverRecipe = components['schemas']['DiscoverRecipe']

/** Recipes offered from free sources ("Discover"): REST, online only, not in the replica. */
const listKey = ['discover', 'list'] as const
const recipeKey = (id: string) => ['discover', 'one', id] as const

const sourceNames: Record<string, string> = { themealdb: 'TheMealDB' }
export const sourceName = (source: string) => sourceNames[source] ?? source

export function useDiscover() {
  return useQuery({
    queryKey: listKey,
    queryFn: () => unwrap(api.GET('/v1/discover')).then((r) => r.recipes),
  })
}

const recipeQuery = (id: string) => ({
  queryKey: recipeKey(id),
  queryFn: () => unwrap(api.GET('/v1/discover/{id}', { params: { path: { id } } })),
})
export const loadDiscoverRecipe = (qc: QueryClient, id: string) =>
  qc.ensureQueryData(recipeQuery(id))

export function useDiscoverRecipe(id: string | undefined) {
  return useQuery({
    ...recipeQuery(id ?? ''),
    enabled: !!id,
    retry: false,
  })
}

/** Dismissed for the whole household, and never offered again. */
export function useDismissDiscover() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(api.DELETE('/v1/discover/{id}', { params: { path: { id } } })),
    onSuccess: (_, id) =>
      qc.setQueryData<DiscoverSummary[]>(listKey, (l) => l?.filter((r) => r.id !== id)),
  })
}

/** Source page → the household's saved recipe from it. */
export const useSavedBySource = (): Map<string, string> =>
  useLiveQuery(
    async () => {
      const saved = await db.recipe.filter((r) => r.saved && !!r.sourceUrl).toArray()
      return new Map(saved.map((r) => [r.sourceUrl as string, r.id]))
    },
    [],
    new Map<string, string>(),
  )

/** Save to the library: an ordinary recipe that links the source as its credit. */
export async function saveDiscover(r: DiscoverRecipe): Promise<string> {
  const id = v7()
  const credit = `Recipe${r.coverBlob ? ' and photo' : ''} from ${sourceName(r.source)}: ${r.pageUrl}`
  const notes = [
    credit,
    r.originUrl ? `Originally from ${r.originUrl}` : null,
    r.servings ? 'Portions and time are estimates.' : null,
  ]
  await dispatch('recipe.create', {
    id,
    versionId: v7(),
    sourceKind: 'url',
    sourceUrl: r.pageUrl,
    subtitle: null,
    tags: r.tags,
    title: r.title,
    servings: r.servings ?? null,
    totalMinutes: r.totalMinutes ?? null,
    discoverId: r.id,
    ingredients: r.ingredients,
    steps: r.steps,
    notes: notes.filter(Boolean).join('\n'),
  })
  if (r.coverBlob) await dispatch('recipe.update', { id, coverBlob: r.coverBlob })
  return id
}
