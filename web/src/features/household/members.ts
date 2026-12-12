import { useQuery } from '@tanstack/react-query'
import { api, unwrap } from '../../api/client'
import type { components } from '../../api/schema'

export type Member = components['schemas']['HouseholdMember']

import { lastMe } from '../auth/session'
import { sharePresence } from './presence'

/** Per household, so a switch or another account never shows someone else's names. */
const cacheKey = () => `stockpot.members.${lastMe.get()?.activeHouseholdId ?? 'none'}`

/** The last member list this device saw, so names show offline too. */
function cached(): Member[] | undefined {
  try {
    const raw = localStorage.getItem(cacheKey())
    const ms: unknown = raw ? JSON.parse(raw) : undefined
    return Array.isArray(ms) ? (ms as Member[]) : undefined
  } catch {
    return undefined
  }
}

async function fetchMembers(): Promise<Member[]> {
  const ms = await unwrap(api.GET('/v1/household/members'))
  const mine = Array.isArray(ms) ? ms.find((m) => m.id === lastMe.get()?.user.id) : undefined
  if (mine) sharePresence.adopt(!!mine.sharesShopping)
  try {
    localStorage.setItem(cacheKey(), JSON.stringify(ms))
  } catch {
    // storage unavailable: names just don't show offline
  }
  return ms
}

/** Members of the active household (names and initials for "Sam added 3"). */
export function useMembers(): Member[] {
  const q = useQuery({
    queryKey: ['household', 'members', lastMe.get()?.activeHouseholdId],
    queryFn: fetchMembers,
    staleTime: 10 * 60_000,
    initialData: cached,
    initialDataUpdatedAt: 0,
  })
  // A test double or an old cache may answer with something else: no names then.
  return Array.isArray(q.data) ? q.data : []
}

/** The first name: "Sam" from "Sam Lee". */
export const firstName = (name: string) => name.trim().split(/\s+/)[0] || name

/** One or two letters for an avatar: "SL" from "Sam Lee", "S" from "Sam". */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  const first = [...(words[0] ?? '')][0] ?? ''
  const last = words.length > 1 ? ([...(words.at(-1) ?? '')][0] ?? '') : ''
  return (first + last).toUpperCase()
}
