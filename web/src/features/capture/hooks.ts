import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../offline/db'
import type { Capture, CaptureLine } from '../../offline/replica'
import './commands' // registers the optimistic reducers

/** Recent captures, newest first (ids are uuidv7, so they sort by time). */
export const useCaptures = (limit = 30): Capture[] =>
  useLiveQuery(
    async () =>
      (await db.capture.toArray()).sort((a, b) => b.id.localeCompare(a.id)).slice(0, limit),
    [limit],
    [] as Capture[],
  )

/** One capture; undefined while loading, null when it isn't in the replica. */
export const useCapture = (id: string | undefined): Capture | undefined | null =>
  useLiveQuery(async () => (id ? ((await db.capture.get(id)) ?? null) : null), [id], undefined)

export const useCaptureLines = (id: string | undefined): CaptureLine[] =>
  useLiveQuery(
    async () =>
      id ? await db.capture_line.where('[captureId+n]').between([id, -1], [id, 1e9]).toArray() : [],
    [id],
    [] as CaptureLine[],
  )
