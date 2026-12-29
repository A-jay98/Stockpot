/** Row types of the plan. Replaced by the replica's once they exist. */

export type Slot = 'breakfast' | 'lunch' | 'dinner'
export type KeyItem = { id: string; name: string; ingredient_id?: string; product_id?: string }
export type Meal = { id: string; name: string; recipeId: string | null; keyItems: KeyItem[] }
export type NoteKind = 'eating_out' | 'takeaway' | 'freezer' | 'leftovers_eaten'
export type PlanEntry = {
  id: string
  date: string
  slot: Slot
  kind: 'cook' | 'note'
  title: string
  mealId: string | null
  recipeId: string | null
  noteKind: NoteKind | null
  stockItemId: string | null
  span: number
  leftoverSlot: 'lunch' | 'dinner' | null
  people: number
  keyState: Record<string, 'have' | 'need'>
  declinedKeys: string[]
  createdAt: string
}
export type PlanPrefs = { people: number; dinnerSpan: number; weekdayMaxMinutes: number | null }
