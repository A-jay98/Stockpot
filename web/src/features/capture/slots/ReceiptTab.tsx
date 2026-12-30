import { useLiveQuery } from 'dexie-react-hooks'
import { Camera, Keyboard, Loader2, Receipt, RotateCcw, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { v7 as uuidv7 } from 'uuid'
import { RECEIPT_MAX_SIDE } from '../../../lib/photos'
import { db } from '../../../offline/db'
import { dispatch } from '../../../offline/outbox'
import type { CaptureStatus } from '../../../offline/replica'
import { Button, toast } from '../../../ui'
import { BlobImage } from '../../photos/BlobImage'
import { PhotoPicker } from '../../photos/PhotoPicker'
import { ReadAgain } from '../../receipts/ReadAgain'
import { ReceiptReview } from '../../receipts/ReceiptReview'
import { useCaptureLines } from '../hooks'
import '../commands'

/** Photos one receipt may take: a long receipt in parts, top to bottom. */
export const MAX_RECEIPT_PHOTOS = 3

const KEY = 'stockpot.receipt.current'

// The receipt being read survives leaving the tab (per device; losing it only hides it here, it
// stays in Recent captures).
const remembered = (): string | null => {
  try {
    return localStorage.getItem(KEY)
  } catch {
    return null
  }
}
const remember = (id: string | null) => {
  try {
    if (id) localStorage.setItem(KEY, id)
    else localStorage.removeItem(KEY)
  } catch {
    // private mode: the tab just starts over next time
  }
}

const reading: Partial<Record<CaptureStatus, string>> = {
  queued: 'Waiting to be read…',
  reading: 'Reading the receipt…',
  matching: 'Matching lines to your products…',
  waiting_quota: 'Waiting for AI quota. It is read as soon as there is some; you can leave.',
}

function Photos({ refs, onRemove }: { refs: string[]; onRemove?: (ref: string) => void }) {
  if (refs.length === 0) return null
  return (
    <ol className="m-0 flex list-none gap-2 p-0" aria-label="Receipt photos">
      {refs.map((ref, i) => (
        <li key={ref} className="relative">
          <BlobImage
            blobRef={ref}
            w={256}
            alt={`Receipt photo ${i + 1}`}
            className="h-[104px] w-[78px] rounded-md border border-border object-cover"
          />
          <span className="absolute bottom-1 left-1 grid size-5 place-items-center rounded-full bg-ink/70 text-[11px] leading-none font-bold text-white">
            {i + 1}
          </span>
          {onRemove && (
            <Button
              size="icon"
              variant="secondary"
              aria-label={`Remove photo ${i + 1}`}
              className="absolute -top-2 -right-2 size-7 rounded-full shadow-card"
              onClick={() => onRemove(ref)}
            >
              <X aria-hidden />
            </Button>
          )}
        </li>
      ))}
    </ol>
  )
}

/**
 * Quick add → Receipt (architecture-m3 §6): photo the receipt (up to three parts of a long one), and
 * the server reads it into lines matched to your products. The tab follows the read live and ends
 * in the shared review list. Works offline: the receipt is read once the photos have uploaded.
 */
export function ReceiptTab() {
  const [id, setId] = useState<string | null>(remembered)
  const [refs, setRefs] = useState<string[]>([])
  // Keyed by id: right after the id changes the live query still holds the previous answer.
  const found = useLiveQuery(
    async () => (id ? { id, row: (await db.capture.get(id)) ?? null } : null),
    [id],
  )
  const capture = found && found.id === id ? found.row : undefined
  const lines = useCaptureLines(id ?? undefined)

  const start = (next: string | null) => {
    remember(next)
    setId(next)
  }
  const retake = () => {
    if (capture && capture.status !== 'committed' && capture.status !== 'cancelled')
      void dispatch('capture.cancel', { id: capture.id })
    setRefs([])
    start(null)
  }
  const picked = (more: string[]) => {
    const all = [...refs, ...more.filter((r) => !refs.includes(r))]
    if (all.length > MAX_RECEIPT_PHOTOS)
      toast({
        title: `A receipt takes up to ${MAX_RECEIPT_PHOTOS} photos`,
        description: 'Only the first ones are kept.',
      })
    setRefs(all.slice(0, MAX_RECEIPT_PHOTOS))
  }
  const read = async () => {
    const next = uuidv7()
    await dispatch('capture.create', { id: next, kind: 'receipt', blobRefs: refs })
    setRefs([])
    start(next)
  }

  // A remembered receipt that isn't in the replica (cleared, or another account): start over.
  const gone = !!id && capture === null
  useEffect(() => {
    if (gone) {
      remember(null)
      setId(null)
    }
  }, [gone])
  if (id && !capture) return null

  if (!capture) {
    const full = refs.length >= MAX_RECEIPT_PHOTOS
    return (
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-3 rounded-lg bg-surface p-4 shadow-card">
          <span className="grid size-[38px] shrink-0 place-items-center rounded-[10px] bg-brand-soft text-brand [&_svg]:size-[19px]">
            <Receipt aria-hidden />
          </span>
          <p className="t-body-sm m-0 text-ink-muted">
            Photograph your receipt flat, in good light. A long one? Take up to {MAX_RECEIPT_PHOTOS}{' '}
            photos, top to bottom. The prices are saved; you choose what goes in the Kitchen or
            comes off your list.
          </p>
        </div>
        <Photos refs={refs} onRemove={(r) => setRefs(refs.filter((x) => x !== r))} />
        <PhotoPicker
          onPicked={picked}
          maxSide={RECEIPT_MAX_SIDE}
          disabled={full}
          cameraLabel={refs.length ? 'Photo the next part' : 'Take photo'}
          libraryLabel="Choose photos"
          className="flex-wrap"
        />
        <Button block disabled={refs.length === 0} onClick={() => void read()}>
          Read receipt{refs.length > 1 ? ` (${refs.length} photos)` : ''}
        </Button>
      </div>
    )
  }

  const pending = reading[capture.status]
  const stuck = capture.status === 'needs_input' || capture.status === 'failed'
  const done = capture.status === 'committed' || capture.status === 'cancelled'
  return (
    <div className="flex flex-col gap-4">
      {pending && (
        <div
          role="status"
          className="flex items-center gap-3 rounded-lg bg-surface p-4 shadow-card"
        >
          <Loader2 className="size-5 shrink-0 animate-spin text-brand" aria-hidden />
          <span className="flex min-w-0 flex-col">
            <b>{pending}</b>
            {capture.status === 'queued' &&
              typeof navigator !== 'undefined' &&
              !navigator.onLine && (
                <span className="text-[13px] text-ink-muted">
                  You're offline: it's sent when you're back online.
                </span>
              )}
          </span>
        </div>
      )}
      {pending && <Photos refs={capture.blobRefs} />}
      {stuck && (
        <div role="alert" className="flex flex-col gap-3 rounded-lg bg-soon-bg p-4">
          <p className="t-body-sm m-0">
            {capture.error?.detail ?? "This receipt couldn't be read."}
          </p>
          <div className="flex flex-wrap gap-2">
            <ReadAgain capture={capture} />
            <Button asChild variant="secondary" size="sm">
              <Link to="/capture" onClick={retake}>
                <Keyboard aria-hidden />
                Type the items instead
              </Link>
            </Button>
          </div>
        </div>
      )}
      {(capture.status === 'review' || capture.status === 'committed') && (
        <ReceiptReview capture={capture} lines={lines} />
      )}
      {capture.status === 'cancelled' && (
        <p className="t-body-sm m-0 text-ink-muted">This receipt was cancelled.</p>
      )}
      {done ? (
        <Button variant="secondary" className="self-start" onClick={() => start(null)}>
          <Camera aria-hidden />
          Photo another receipt
        </Button>
      ) : (
        <Button variant="ghost" className="self-start" onClick={retake}>
          <RotateCcw aria-hidden />
          Retake photo
        </Button>
      )}
    </div>
  )
}
