import 'fake-indexeddb/auto'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import { addDays, today } from '../inventory/dates'
import { entry } from './logic/fixtures'
import { thawText } from './logic/thaw'
import { ThawLine } from './slots/ThawLine'

vi.mock('./flag', () => ({ useMealPlanning: () => true }))

afterEach(async () => {
  cleanup()
  await Promise.all(db.tables.map((t) => t.clear()))
})

test('words one thing and several', () => {
  expect(thawText(['Chicken'])).toBe('Take the chicken out to thaw, for tomorrow')
  expect(thawText(['Chicken', 'Salmon'])).toBe('Take 2 things out to thaw, for tomorrow')
})

test('links to the plan when tomorrow needs something out of the freezer', async () => {
  await db.plan_entry.put(
    entry('a', 0, {
      date: addDays(today(), 1),
      kind: 'note',
      noteKind: 'freezer',
      title: 'Chili',
      mealId: null,
    }),
  )
  render(<ThawLine />, { wrapper: MemoryRouter })
  const link = await screen.findByRole('link', {
    name: 'Take the chili out to thaw, for tomorrow',
  })
  expect(link).toHaveAttribute('href', '/cook/plan')
})
