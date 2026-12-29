/** What the user picked or typed in an add field, shared by every add flow (list, kitchen, capture). */
export type PickedItem = {
  productId?: string
  /**
   * Added as a new item, exactly as typed: only a product with this very name is reused, never
   * one that merely folds to it ("Pigs in a blanket" is not "Pig in a blanket").
   */
  asTyped?: boolean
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
