import { v5 } from 'uuid'

/**
 * Ids a capture commit derives from the line id, the same as `internal/capture` (uuidv5 with the
 * line or item id as namespace), so the optimistic commit writes the rows the server will.
 */

/** The stock item a line adds (the whole pack, before any split). */
export const itemId = (lineId: string) => v5('capture.item', lineId)

/** The i-th (1-based) portion a split line cuts. */
export const partId = (lineId: string, i: number) => v5(`capture.part.${i}`, lineId)

/** The id a line's new product is created under. */
export const productId = (lineId: string) => v5('capture.product', lineId)

/** The barcode link a scanned line makes on commit. */
export const barcodeId = (lineId: string) => v5('capture.barcode', lineId)

/** The line that takes a line's place when its receipt is undone. */
export const reopenedId = (lineId: string) => v5('capture.reopen', lineId)

/** The stock event `op` ("add", "split", "undo") writes for an item. */
export const eventId = (item: string, op: 'add' | 'split' | 'undo') => v5(`capture.${op}`, item)
