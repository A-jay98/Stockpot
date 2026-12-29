import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../../offline/db'
import { entry, item, meal, NOW } from './logic/fixtures'
import { loadPlan } from './usePlan'

describe('loadPlan', () => {
  beforeEach(async () => {
    await Promise.all(db.tables.map((t) => t.clear()))
    await db.shopping_list.put({ id: 'list', name: 'List', sort: 0 } as never)
    await db.stock_item.put({ id: 's', productId: 'p', amountKind: 'level' } as never)
  })

  it('loads nothing else without a plan', async () => {
    const plan = await loadPlan(NOW)
    expect(plan.entries).toEqual([])
    expect(plan.world).toBeUndefined()
  })

  it('still offers to remove rows the plan left on the list', async () => {
    await db.shopping_item.put(item('row', { planManaged: true, planKey: 'i:feta' }))
    expect((await loadPlan(NOW)).diff.remove.map((i) => i.id)).toEqual(['row'])
  })

  it('only compares against the default list', async () => {
    await db.shopping_item.put(
      item('row', { listId: 'other', planManaged: true, planKey: 'i:feta' }),
    )
    expect((await loadPlan(NOW)).diff.remove).toEqual([])
  })

  it('derives slots, needs and the list difference', async () => {
    await db.meal.put(meal('m', ['feta']))
    await db.ingredient.put({ id: 'feta', slug: 'feta', name: 'Feta' } as never)
    await db.plan_entry.put(entry('a', 0, { mealId: 'm', span: 2 }))
    const plan = await loadPlan(NOW)
    expect(plan.derived.slots.get(`${plan.today}|dinner`)?.entries).toHaveLength(1)
    expect(plan.demand.entries.get('a')?.lines).toHaveLength(1)
    expect(plan.diff.add.map((t) => t.key)).toEqual(['i:feta'])
  })
})
