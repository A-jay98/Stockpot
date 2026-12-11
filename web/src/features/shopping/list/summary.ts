import type { ShoppingItem } from '../../../offline/replica'
import { firstName, type Member } from '../../household/members'
import { isNewSince } from './seen'

/** "Sam added 3", "Sam and Kim added 5", "2 people added 4": other members' adds since you looked. */
export function addedSince(
  items: ShoppingItem[],
  seenAt: string | null,
  meId: string | undefined,
  members: Map<string, Member>,
): { text: string; count: number; names: string[]; firstId?: string } | null {
  const fresh = items
    .filter((i) => !i.checkedAt && isNewSince(i, seenAt, meId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  if (fresh.length === 0) return null
  const counts = new Map<string, number>()
  for (const i of fresh) if (i.addedBy) counts.set(i.addedBy, (counts.get(i.addedBy) ?? 0) + 1)
  const who = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => members.get(id))
  const names = who.map((m) => (m ? firstName(m.displayName) : null))
  const known = names.filter((n): n is string => !!n)
  const subject =
    known.length === names.length && known.length === 1
      ? known[0]
      : known.length === names.length && known.length === 2
        ? `${known[0]} and ${known[1]}`
        : names.length === 1
          ? 'Someone'
          : `${names.length} people`
  return {
    text: `${subject} added ${fresh.length}`,
    count: fresh.length,
    names: who.flatMap((m) => (m ? [m.displayName] : [])),
    firstId: fresh[0]?.id,
  }
}
