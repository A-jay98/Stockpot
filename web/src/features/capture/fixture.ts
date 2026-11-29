import { v7 } from 'uuid'
import type { StockpotDB } from '../../offline/db'
import type { Capture, CaptureLine } from '../../offline/replica'

/**
 * Dev only: a read receipt (the mockup's No Frills one) written straight into the replica, so the
 * review list can be built and screenshotted before the receipt reader exists. Never synced: the
 * server has no such capture, so committing it is rejected and shows in "Couldn't sync".
 */

type Row = [
  raw: string,
  name: string | null,
  qty: string | null,
  unit: string | null,
  where: 'fridge' | 'freezer' | 'pantry' | null,
  extra?: Partial<CaptureLine>,
]

const rows: Row[] = [
  ['PC BLK BEANS 540ML', 'Black beans, canned', '540', 'ml', 'pantry', { count: 2 }],
  ['NN BANANAS', 'Bananas', '1.1', 'kg', 'pantry'],
  ['LACTANTIA 2% 2L', 'Milk 2%', '2', 'l', 'fridge'],
  ['LN GRND BEEF 2KG', 'Ground beef, lean', '2', 'kg', 'fridge', { split: { parts: 4 } }],
  ['DEMPSTER WW BREAD', 'Whole wheat bread', '1', 'ea', 'pantry'],
  ['GRK YOG PLAIN 750G', 'Greek yogurt, plain', '750', 'g', 'fridge'],
  ['BAG FEE', null, null, null, null, { kind: 'not_food', state: 'skipped' }],
  ['CILANTRO', 'Cilantro', '1', 'bunch', 'fridge'],
  [
    'MCCAIN FRIES 1KG',
    'Frozen fries',
    '1',
    'kg',
    'freezer',
    { matchSource: 'llm', matchConfidence: 0.8 },
  ],
  ['SC CHIPS ??', null, null, null, null, { kind: 'unclear', state: 'needs_you' }],
]

/** Ingredient words to look up for the icon ("Black beans, canned" → "black beans"). */
const key = (name: string) => name.split(',')[0]?.replace(/ 2%$/, '').trim().toLowerCase() ?? ''

export async function loadSampleReceipt(db: StockpotDB): Promise<string> {
  const id = v7()
  const now = new Date().toISOString()
  const household = (await db.meta.get('sync.household'))?.value
  const base = (rowId: string) => ({
    id: rowId,
    householdId: typeof household === 'string' ? household : null,
    createdAt: now,
    updatedAt: now,
    rev: 0,
  })
  const [locations, ingredients, stores] = await Promise.all([
    db.location.toArray(),
    db.ingredient.toArray(),
    db.store.toArray(),
  ])
  const loc = (k: Row[4]) => (k ? (locations.find((l) => l.kind === k)?.id ?? null) : null)
  const ingredient = (name: string | null) => {
    if (!name) return null
    const k = key(name)
    const words = k.split(' ')
    return (
      (
        ingredients.find((i) => i.name.toLowerCase() === k) ??
        ingredients.find((i) => i.name.toLowerCase() === words.at(-1)) ??
        ingredients.find((i) => i.plural?.toLowerCase() === k)
      )?.id ?? null
    )
  }
  const lines: CaptureLine[] = rows.map(([raw, name, qty, unit, where, extra], i) => {
    const freezer = locations.find((l) => l.kind === 'freezer')?.id ?? null
    const { split, ...rest } = extra ?? {}
    return {
      ...base(v7()),
      captureId: id,
      n: i + 1,
      raw,
      name,
      qty,
      unit,
      count: 1,
      priceCents: null,
      kind: 'food',
      productId: null,
      ingredientId: ingredient(name),
      matchSource: name ? 'rule' : 'none',
      matchConfidence: name ? 0.95 : null,
      locationId: loc(where),
      expiresOn: null,
      expiryKind: null,
      amountKind: 'exact',
      split: split ? { ...split, location_id: freezer } : null,
      state: 'proposed',
      stockItemIds: [],
      shoppingItemId: null,
      barcode: null,
      ...rest,
    }
  })
  const capture: Capture = {
    ...base(id),
    kind: 'receipt',
    status: 'review',
    blobRefs: [],
    inputText: null,
    storeId: stores.find((s) => /no ?frills/i.test(s.name))?.id ?? null,
    storeText: 'No Frills',
    purchasedAt: now,
    summary: { lines: 14, matched: 9, needs_you: 1, skipped: 1 },
    error: null,
    attempts: 1,
    createdBy: null,
    committedAt: null,
    committedBy: null,
    undoneAt: null,
  }
  await db.transaction('rw', db.capture, db.capture_line, async () => {
    await db.capture.put(capture)
    await db.capture_line.bulkPut(lines)
  })
  return id
}
