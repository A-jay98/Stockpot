import {
  ChevronDown,
  ChevronRight,
  FlaskConical,
  Keyboard,
  Mic,
  Receipt,
  ScanBarcode,
  Trash2,
} from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { Page } from '../../app/Page'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import type { Capture, CaptureStatus } from '../../offline/replica'
import {
  Badge,
  type BadgeProps,
  Button,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from '../../ui'
import { canDelete } from './commands'
import { loadSampleReceipt } from './fixture'
import { useCaptures } from './hooks'
import { summaryText } from './review/CaptureReview'

const kindIcon = { receipt: Receipt, text: Keyboard, voice: Mic, barcode: ScanBarcode }
const kindName = {
  receipt: 'Receipt',
  text: 'Typed list',
  voice: 'Dictated list',
  barcode: 'Scans',
}

const statusLabel: Record<CaptureStatus, [string, BadgeProps['tone']]> = {
  queued: ['Waiting', 'neutral'],
  reading: ['Reading…', 'brand'],
  matching: ['Matching…', 'brand'],
  review: ['Check it', 'soon'],
  committed: ['Added', 'fresh'],
  failed: ['Failed', 'expired'],
  needs_input: ['Needs you', 'soon'],
  waiting_quota: ['Waiting for AI quota', 'neutral'],
  cancelled: ['Cancelled', 'neutral'],
}

/** Done: added, undone or cancelled. Everything else still wants a look. */
export const isDone = (c: Capture) =>
  c.status === 'committed' || c.status === 'cancelled' || c.undoneAt !== null

function DeleteButton({ c }: { c: Capture }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Delete ${kindName[c.kind].toLowerCase()}`}
          className="mr-2 shrink-0 text-ink-muted"
        >
          <Trash2 />
        </Button>
      </DialogTrigger>
      <DialogContent
        title="Delete this capture?"
        description="Nothing from it is in your kitchen. Its lines and photos go too."
      >
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="secondary">Keep</Button>
          </DialogClose>
          <DialogClose asChild>
            <Button variant="danger" onClick={() => void dispatch('capture.delete', { id: c.id })}>
              Delete
            </Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function CaptureRow({ c, done }: { c: Capture; done?: boolean }) {
  const Icon = kindIcon[c.kind]
  const [label, tone] = c.undoneAt ? (['Undone', 'neutral'] as const) : statusLabel[c.status]
  const at = new Date(c.purchasedAt ?? c.createdAt).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
  return (
    <li className="flex items-center">
      <Link
        to={`/captures/${c.id}`}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-3 py-[11px] pl-4 text-ink no-underline hover:bg-surface-2',
          !canDelete(c) && 'pr-4',
          done && 'opacity-60',
        )}
      >
        <span className="grid size-[38px] shrink-0 place-items-center rounded-[10px] bg-surface-2 text-ink-muted [&_svg]:size-[19px]">
          <Icon aria-hidden />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-semibold">
            {kindName[c.kind]}
            {c.storeText ? ` · ${c.storeText}` : ''}
          </span>
          <span className="truncate text-[13px] text-ink-muted">
            {at} · {summaryText(c)}
          </span>
        </span>
        <Badge tone={done ? 'neutral' : tone}>{label}</Badge>
        {!canDelete(c) && <ChevronRight className="size-4 text-ink-muted" aria-hidden />}
      </Link>
      {canDelete(c) && <DeleteButton c={c} />}
    </li>
  )
}

const listClass =
  'm-0 list-none rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border'

/**
 * Recent captures with their status; receipts being read update live as their rows sync. Open
 * ones come first and can be deleted; done ones are greyed out under a collapsed "Done" header.
 */
export function CapturesPage() {
  const captures = useCaptures()
  const navigate = useNavigate()
  const [showDone, setShowDone] = useState(false)
  const open = captures.filter((c) => !isDone(c))
  const done = captures.filter(isDone)
  return (
    <Page title="Recent captures">
      {captures.length === 0 ? (
        <p className="t-body-sm m-0 text-ink-muted">
          Nothing captured yet. Receipts, typed lists and scans show up here.
        </p>
      ) : open.length === 0 ? (
        <p className="t-body-sm m-0 text-ink-muted">Nothing waiting for you.</p>
      ) : (
        <ul className={listClass} aria-label="Waiting">
          {open.map((c) => (
            <CaptureRow key={c.id} c={c} />
          ))}
        </ul>
      )}
      {done.length > 0 && (
        <section className="flex flex-col gap-2">
          <button
            type="button"
            aria-expanded={showDone}
            onClick={() => setShowDone((s) => !s)}
            className="flex items-center gap-1 self-start border-0 bg-transparent p-0 font-semibold text-[13px] text-ink-muted"
          >
            {showDone ? (
              <ChevronDown className="size-4" aria-hidden />
            ) : (
              <ChevronRight className="size-4" aria-hidden />
            )}
            Done · {done.length}
          </button>
          {showDone && (
            <ul className={listClass} aria-label="Done">
              {done.map((c) => (
                <CaptureRow key={c.id} c={c} done />
              ))}
            </ul>
          )}
        </section>
      )}
      {import.meta.env.DEV && (
        <Button
          variant="secondary"
          className="self-start"
          onClick={async () => navigate(`/captures/${await loadSampleReceipt(db)}`)}
        >
          <FlaskConical aria-hidden />
          Load a sample receipt (dev)
        </Button>
      )}
    </Page>
  )
}
