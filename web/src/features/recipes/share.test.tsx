import 'fake-indexeddb/auto'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import { pendingCommands } from '../../offline/outbox'
import { renderApp } from '../../test-utils'
import { decodeShare, encodeShare, type SharedRecipe, shareUrl } from './share'

const HH = '0190a1b2-0000-7000-8000-0000000000a1'

const sample: SharedRecipe = {
  title: 'Khoresh gheymeh',
  subtitle: 'Split pea and beef stew',
  servings: 6,
  totalMinutes: 120,
  ingredients: ['For the stew:', '500 g beef', '½ cup split peas', 'Topping:', 'fries'],
  steps: [{ text: 'Brown the beef.', minutes: 10 }, { text: 'Simmer with the peas.' }],
  notes: 'Better the next day. ۱۲۳',
  tags: ['dinner', 'persian'],
  sourceUrl: 'https://example.com/gheymeh',
}

beforeEach(async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('offline')
  })
  await db.meta.put({ key: 'sync.household', value: HH })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

test('a recipe survives the round trip, compressed and URL-safe', async () => {
  const frag = await encodeShare(sample)
  expect(frag[0]).toBe('1')
  expect(frag).toMatch(/^[A-Za-z0-9_-]+$/)
  expect(await decodeShare(`#${frag}`)).toEqual(sample)
  const url = await shareUrl(sample, 'https://stockpot.test')
  expect(url.startsWith('https://stockpot.test/r#1')).toBe(true)
})

test('the uncompressed format decodes too', async () => {
  const json = JSON.stringify({ t: 'Toast', i: ['1 slice bread'], st: [['Toast it', 2]] })
  const b64 = btoa(json).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  expect(await decodeShare(`0${b64}`)).toMatchObject({
    title: 'Toast',
    ingredients: ['1 slice bread'],
    steps: [{ text: 'Toast it', minutes: 2 }],
  })
})

test('broken or hostile links decode to null', async () => {
  const frag = await encodeShare(sample)
  expect(await decodeShare('')).toBeNull()
  expect(await decodeShare(frag.slice(0, 20))).toBeNull()
  expect(await decodeShare('9abc')).toBeNull()
  expect(await decodeShare('1***')).toBeNull()
  expect(await decodeShare(`0${btoa('{"t":""}')}`)).toBeNull()
  const js = btoa(JSON.stringify({ t: 'x', i: [], st: [], u: 'javascript:alert(1)' }))
  expect((await decodeShare(`0${js.replace(/=+$/, '')}`))?.sourceUrl).toBeNull()
})

test('opening a link previews the recipe and saves a copy', async () => {
  const frag = await encodeShare(sample)
  const { router } = renderApp(`/r#${frag}`)
  expect(await screen.findByRole('heading', { name: 'Khoresh gheymeh' })).toBeInTheDocument()
  expect(screen.getByText('500 g beef')).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Topping' })).toBeInTheDocument()
  expect(screen.getByText('Simmer with the peas.')).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: /save to my recipes/i }))
  await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/recipes\/[\w-]+$/))
  const [cmd] = await pendingCommands()
  expect(cmd?.type).toBe('recipe.create')
  expect(cmd?.payload).toMatchObject({
    title: 'Khoresh gheymeh',
    sourceKind: 'url',
    sourceUrl: 'https://example.com/gheymeh',
    ingredients: sample.ingredients,
    tags: ['dinner', 'persian'],
  })
})

test('signed out, the preview asks to sign in and keeps the link', async () => {
  const frag = await encodeShare(sample)
  renderApp(`/r#${frag}`, { me: null })
  const link = await screen.findByRole('link', { name: /sign in/i })
  expect(link.getAttribute('href')).toBe(`/login?next=${encodeURIComponent(`/r#${frag}`)}`)
  expect(screen.queryByRole('button', { name: /save to my recipes/i })).toBeNull()
})

test('a damaged link says so', async () => {
  renderApp('/r#1AAAA')
  expect(await screen.findByText("Can't open this recipe")).toBeInTheDocument()
})

test('Share on a recipe copies a link that opens the same recipe', async () => {
  const R = '0190a1b2-0000-7000-8000-00000000f001'
  const V = '0190a1b2-0000-7000-8000-0000000000b1'
  const T = '2026-11-20T10:00:00Z'
  const base = { householdId: HH, createdAt: T, updatedAt: T, rev: 3 }
  await db.recipe.put({
    ...base,
    id: R,
    title: 'Toast',
    subtitle: null,
    sourceKind: 'manual',
    sourceUrl: null,
    sourceLang: null,
    currentVersionId: V,
    servings: 1,
    totalMinutes: 5,
    coverBlob: 'sha256-abc',
    tags: [],
    saved: true,
    ideaExpiresAt: null,
    cookedCount: 0,
    lastCookedAt: null,
    importId: null,
  })
  await db.recipe_version.put({
    ...base,
    id: V,
    recipeId: R,
    n: 1,
    parentVersionId: null,
    origin: 'manual',
    changeSummary: null,
    title: 'Toast',
    servings: 1,
    totalMinutes: 5,
    ingredients: [
      {
        line_id: 'a',
        group: 'Base',
        raw: '1 slice bread',
        name: 'bread',
        optional: false,
        staple: false,
      },
    ],
    steps: [{ text: 'Toast it', minutes: 2 }],
    notes: null,
    original: null,
    originalVersionId: null,
    createdBy: null,
  })
  const writeText = vi.fn(async (_: string) => {})
  vi.stubGlobal('navigator', { ...navigator, share: undefined, clipboard: { writeText } })
  renderApp(`/recipes/${R}`)
  const btn = await screen.findByRole('button', { name: 'Share recipe' })
  await waitFor(() => expect(btn).toBeEnabled())
  fireEvent.click(btn)
  await waitFor(() => expect(writeText).toHaveBeenCalled())
  const url = new URL(writeText.mock.calls[0]?.[0] ?? '')
  expect(url.pathname).toBe('/r')
  expect(await decodeShare(url.hash)).toMatchObject({
    title: 'Toast',
    ingredients: ['Base:', '1 slice bread'],
    steps: [{ text: 'Toast it', minutes: 2 }],
  })
  expect(await screen.findByText('Link copied')).toBeInTheDocument()
})
