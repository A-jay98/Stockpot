import { describe, expect, it } from 'vitest'
import shared from '../../../../../internal/plan/testdata/thaw.json'
import type { Category, Location, PlanNoteKind } from '../../../offline/replica'
import { entry, ingredient, line, meal, product, recipe, stock, world } from './fixtures'
import { thawNeeded } from './thaw'

type Line = {
  name: string
  ingredient?: string
  optional?: boolean
  staple?: boolean
  state?: 'need'
}

describe('thawing (shared with Go)', () => {
  it.each(shared.cases)('$name', (c) => {
    const lines = c.lines as Line[]
    const light = 'light' in c.entry
    const e = entry('a', 2, {
      date: c.entry.date,
      kind: c.entry.kind as 'cook' | 'note',
      noteKind: ((c.entry as { noteKind?: PlanNoteKind }).noteKind ?? null) as PlanNoteKind | null,
      recipeId: light ? null : 'r',
      mealId: light ? 'm' : null,
      keyState: Object.fromEntries(lines.flatMap((l) => (l.state ? [[l.name, l.state]] : []))),
    })
    const w = world({
      recipes: light
        ? []
        : [
            recipe(
              'r',
              lines.map((l) =>
                line(l.name, undefined, {
                  ingredient_id: l.ingredient,
                  optional: !!l.optional,
                  staple: !!l.staple,
                }),
              ),
            ),
          ],
      meals: light
        ? [
            meal(
              'm',
              lines.map((l) => ({ id: l.name, name: l.name, ingredient_id: l.ingredient })),
            ),
          ]
        : [],
      ingredients: shared.ingredients.map((i) =>
        ingredient(i.id, { parentId: i.parent ?? null, categoryId: i.category }),
      ),
      products: c.stock.map((s, n) =>
        product(`p${n}`, {
          name: s.name,
          ingredientId: s.ingredient,
          mealId: 'leftover' in s ? 'other' : null,
        }),
      ),
      locations: [
        { id: 'freezer', kind: 'freezer' } as Location,
        { id: 'fridge', kind: 'fridge' } as Location,
      ],
      stock: c.stock.map((s, n) => {
        const x = s as { freezer: boolean; expiresOn?: string; empty?: boolean }
        return stock(`s${n}`, `p${n}`, x.empty ? '0' : 'full', {
          locationId: x.freezer ? 'freezer' : 'fridge',
          expiresOn: x.expiresOn ?? null,
        })
      }),
    })
    for (const i of shared.ingredients)
      w.categories.set(i.category, { id: i.category, slug: i.category } as Category)
    expect(thawNeeded(w, e, 'cooked' in c.entry)).toBe(c.want)
  })
})
