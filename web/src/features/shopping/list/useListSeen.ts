import { useEffect, useState } from 'react'
import { listSeen } from './seen'

/** The look a page just left, so a remount right away (StrictMode, a fast re-render) keeps it. */
const lastVisit = new Map<string, { seenAt: string | null; leftAt: number }>()
const REMOUNT_MS = 1000

/**
 * When this user last looked at the List before this visit. The visit itself counts as a look
 * once it ends (leaving the page or the app going to the background), so dots stay put while
 * the user reads them.
 */
export function useListSeen(userId: string | undefined): string | null {
  const [seenAt, setSeenAt] = useState<string | null>(null)
  useEffect(() => {
    if (!userId) return
    const recent = lastVisit.get(userId)
    const prev =
      recent && Date.now() - recent.leftAt < REMOUNT_MS ? recent.seenAt : listSeen.get(userId)
    setSeenAt(prev)
    const mark = () => listSeen.set(userId, new Date().toISOString())
    const onHide = () => {
      if (document.visibilityState === 'hidden') mark()
    }
    document.addEventListener('visibilitychange', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      lastVisit.set(userId, { seenAt: prev, leftAt: Date.now() })
      mark()
    }
  }, [userId])
  return seenAt
}
