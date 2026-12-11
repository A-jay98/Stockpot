import type { ShoppingItem } from '../../../offline/replica'

/**
 * When this user last looked at the List, per device (architecture-ux-aplus §3: the
 * new-since-you-looked dot is local only). Absent until the first look.
 */
const key = (userId: string) => `stockpot.list.seen.${userId}`

export const listSeen = {
  get(userId: string): string | null {
    try {
      return localStorage.getItem(key(userId))
    } catch {
      return null
    }
  },
  set(userId: string, at: string) {
    try {
      localStorage.setItem(key(userId), at)
    } catch {
      // storage unavailable: every look is a first look, so no dots
    }
  },
}

/**
 * An item someone else added after this user last looked. Nothing is new on a first look, so a
 * fresh install doesn't light up the whole list.
 */
export function isNewSince(item: ShoppingItem, seenAt: string | null, meId: string | undefined) {
  if (!seenAt || !item.addedBy || item.addedBy === meId) return false
  return Date.parse(item.createdAt) > Date.parse(seenAt)
}
