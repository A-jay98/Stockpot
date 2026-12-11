import { useEffect, useState } from 'react'
import { listSeen } from './seen'

/** The look a page just left, so a remount right away (StrictMode, a fast re-render) keeps it. */
const lastVisit = new Map<string, { seenAt: string | null; markedAt: string }>()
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
    const stored = listSeen.get(userId)
    const recent = lastVisit.get(userId)
    // Only our own mark from a moment ago is skipped; any other write (another tab) stands.
    const remount =
      recent && stored === recent.markedAt && Date.now() - Date.parse(recent.markedAt) < REMOUNT_MS
    const prev = remount ? recent.seenAt : stored
    setSeenAt(prev)
    const mark = () => {
      const at = new Date().toISOString()
      listSeen.set(userId, at)
      return at
    }
    const onHide = () => {
      if (document.visibilityState === 'hidden') mark()
    }
    document.addEventListener('visibilitychange', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      lastVisit.set(userId, { seenAt: prev, markedAt: mark() })
    }
  }, [userId])
  return seenAt
}
