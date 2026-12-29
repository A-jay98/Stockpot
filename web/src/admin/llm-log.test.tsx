import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { jsonResponse, renderApp } from '../test-utils'
import type { LLMLogDetail, LLMLogEntry } from './api'

const entry = (over: Partial<LLMLogEntry>): LLMLogEntry => ({
  id: 7,
  time: '2026-12-29T10:00:00Z',
  feature: 'catalog_enrich',
  ask: 'Which ingredient is this?\nPigs in a blanket',
  status: 'ok',
  problem: true,
  provider: 'gemini',
  model: 'flash',
  cached: false,
  background: true,
  latencyMs: 1200,
  tokensIn: 900,
  tokensOut: 80,
  reply: JSON.stringify({
    items: [
      {
        ref: 'i1',
        ingredient_slug: '',
        new_ingredient: { name: 'Pigs in a blanket', parent_slug: 'sausage-roll', aliases: [] },
        shelf_life: { fridge: 3, freezer: 60, pantry: 0 },
        confidence: 0.62,
      },
    ],
  }),
  notes: [{ ok: false, text: 'Pigs in a blanket: not used, no ingredient called "sausage-roll"' }],
  names: { i1: 'Pigs in a blanket' },
  attempts: [
    {
      provider: 'gemini',
      model: 'flash',
      status: 'ok',
      latencyMs: 1200,
      tokensIn: 1,
      tokensOut: 1,
    },
  ],
  ...over,
})

const down = entry({
  id: 6,
  feature: 'recipes_chat',
  ask: 'Mac and cheese:\nCan I skip the eggs?',
  status: 'unavailable',
  provider: undefined,
  model: undefined,
  reply: undefined,
  notes: [],
  background: false,
  userName: 'Sam',
  attempts: [
    {
      provider: 'groq',
      status: 'skipped',
      error: 'no API key',
      latencyMs: 0,
      tokensIn: 0,
      tokensOut: 0,
    },
  ],
})

const detail: LLMLogDetail = {
  entry: entry({ requestId: 'req-1' }),
  messages: [
    { role: 'system', text: 'You match grocery product names.', images: 0 },
    { role: 'user', text: '{"items":[]}', images: 0 },
  ],
  schema: { type: 'object' },
  bodies: [{ request: '{"model":"flash"}', response: '{"choices":[]}' }],
}

function mockApi() {
  const urls: URL[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (req: Request) => {
      const url = new URL(req.url)
      const path = url.pathname.replace(/^\/api/, '')
      if (path === '/v1/admin/llm/log') {
        urls.push(url)
        return jsonResponse({ items: [entry({}), down] })
      }
      if (path === '/v1/admin/llm/log/7') return jsonResponse(detail)
      return jsonResponse({ title: 'Not Found', status: 404 }, 404)
    }),
  )
  return urls
}

afterEach(() => vi.unstubAllGlobals())

test('shows question, readable answer and why it was not used', async () => {
  mockApi()
  renderApp('/admin/llm-log')
  const e = await screen.findByRole('listitem', { name: /Which ingredient is this/ })
  expect(within(e).getByText('Match ingredients')).toBeVisible()
  expect(within(e).getByText('62%')).toBeVisible()
  expect(within(e).getByText('fridge 3, freezer 60', { exact: false })).toBeVisible()
  expect(within(e).queryByText(/Ingredient slug/)).toBeNull() // left empty
  expect(within(e).getByText(/not used, no ingredient called "sausage-roll"/)).toBeVisible()

  const failed = screen.getByRole('listitem', { name: /skip the eggs/ })
  expect(within(failed).getByText('Nobody could answer')).toBeVisible()
  expect(within(failed).getByText('groq skipped: no API key')).toBeVisible()
  expect(within(failed).getByText(/Sam/)).toBeVisible()
})

test('filters go to the server and the full log has prompt and raw bodies', async () => {
  const urls = mockApi()
  const user = userEvent.setup()
  renderApp('/admin/llm-log?show=problems')
  await user.type(await screen.findByRole('searchbox', { name: 'Search the log' }), 'pigs')
  await user.click(screen.getByRole('checkbox', { name: 'Search full prompts too' }))
  await vi.waitFor(() =>
    expect(Object.fromEntries(urls.at(-1)?.searchParams ?? [])).toEqual({
      q: 'pigs',
      deep: 'true',
      problems: 'true',
    }),
  )

  const e = await screen.findByRole('listitem', { name: /Which ingredient is this/ })
  await user.click(within(e).getByRole('button', { name: 'Full log' }))
  const dialog = await screen.findByRole('dialog', { name: 'Full log' })
  expect(await within(dialog).findByText('You match grocery product names.')).toBeInTheDocument()
  expect(within(dialog).getByText(/"choices"/)).toBeInTheDocument()
  expect(within(dialog).getByRole('link', { name: 'server log lines' })).toHaveAttribute(
    'href',
    '/admin/logs?level=debug&requestId=req-1',
  )
})
