import { Sparkles } from 'lucide-react'
import { useState } from 'react'
import { v7 } from 'uuid'
import { db } from '../../../offline/db'
import { dispatch } from '../../../offline/outbox'
import type { Meal } from '../../../offline/replica'
import { Button, toast } from '../../../ui'
import { suggestKeyItems, whyNot } from '../assist'
import { mealKey } from '../keys'

const MAX_KEY_ITEMS = 30
const list = new Intl.ListFormat('en', { type: 'conjunction' })

/** Adds the suggested key items the meal doesn't have yet, with Undo. */
async function suggest(mealId: string, name: string) {
  let suggested: Awaited<ReturnType<typeof suggestKeyItems>>
  try {
    suggested = await suggestKeyItems(name)
  } catch (err) {
    toast({ title: `${whyNot(err)} Add the items yourself.`, tone: 'error' })
    return
  }
  // Read again: items may have been added while the model was thinking.
  const meal = await db.meal.get(mealId)
  if (!meal) return
  const names = new Set(meal.keyItems.map((i) => mealKey(i.name)))
  const ingredients = new Set(meal.keyItems.map((i) => i.ingredient_id).filter(Boolean))
  const fresh = suggested
    .filter((s) => !names.has(mealKey(s.name)))
    .filter((s) => !(s.ingredientId && ingredients.has(s.ingredientId)))
    .slice(0, MAX_KEY_ITEMS - meal.keyItems.length)
    .map((s) => ({ id: v7(), name: s.name, ingredientId: s.ingredientId }))
  if (fresh.length === 0) {
    toast({ title: 'Nothing to add.' })
    return
  }
  for (const item of fresh) await dispatch('meal.item.add', { mealId, item })
  toast({
    title: `Added ${list.format(fresh.map((i) => i.name.toLowerCase()))}.`,
    tone: 'success',
    action: {
      label: 'Undo',
      onClick: async () => {
        for (const i of fresh) await dispatch('meal.item.remove', { mealId, itemId: i.id })
      },
    },
  })
}

/** Under a light meal's key items: ask for suggestions while there are hardly any. */
export function SuggestItems({ meal }: { meal: Meal; entryId: string }) {
  const [busy, setBusy] = useState(false)
  if (meal.keyItems.length >= 2)
    return <p className="t-body-sm m-0 text-ink-muted">Remembered for the next time you plan it.</p>
  return (
    <Button
      variant="secondary"
      size="sm"
      className="self-start"
      disabled={busy}
      onClick={async () => {
        setBusy(true)
        await suggest(meal.id, meal.name)
        setBusy(false)
      }}
    >
      <Sparkles aria-hidden />
      {busy ? 'Thinking…' : 'Suggest key items'}
    </Button>
  )
}
