import { expect, it } from 'vitest'
import { demand } from './demand'
import { day, entry, line, NOW, recipe, stock, world } from './fixtures'
import { ownCandidates, rankFor } from './rank'

it('plans a big household quickly', () => {
  const names = Array.from({ length: 250 }, (_, i) => `i${i}`)
  const recipes = Array.from({ length: 300 }, (_, r) =>
    recipe(
      `r${r}`,
      Array.from({ length: 12 }, (_, l) => line(names[(r * 7 + l * 13) % 250] as string, '200 g')),
    ),
  )
  const w = world({
    recipes,
    stock: Array.from({ length: 500 }, (_, i) =>
      stock(`s${i}`, names[i % 250] as string, '150 g', { expiresOn: day(i % 20) }),
    ),
    entries: Array.from({ length: 20 }, (_, i) => entry(`e${i}`, i % 10, { recipeId: `r${i}` })),
  })
  const run = () => {
    const start = performance.now()
    demand(w, { cooked: new Map() }, NOW)
    rankFor({ date: day(11), slot: 'dinner' }, ownCandidates(w), w, NOW)
    return performance.now() - start
  }
  const times = [run(), run(), run(), run(), run()].sort((a, b) => a - b)
  console.info(`demand + ranking: ${times[2]?.toFixed(1)} ms (median of 5)`)
  // The target is 50 ms; CI machines are slower and noisier.
  expect(times[2]).toBeLessThan(250)
})
