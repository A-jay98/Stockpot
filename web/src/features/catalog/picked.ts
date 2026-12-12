/** What the user picked or typed in an add field, shared by every add flow (list, kitchen, capture). */
export type PickedItem = {
  productId?: string
  ingredientId?: string
  name: string
  brand?: string
  storeIds: string[]
  qty?: string
  unit?: string
  categoryId?: string
  /** An amount was typed ("2 milk"), not prefilled from what's usually bought. */
  qtyTyped?: boolean
  /** The unit was typed ("2 kg cheese"), i.e. chosen by hand rather than prefilled. */
  unitTyped?: boolean
  /** A store was typed ("milk @costco"): it beats the list's store filter. */
  storeTyped?: boolean
}
