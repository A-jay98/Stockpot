import { ChevronRight, FlaskConical, Keyboard, Mic, Receipt, ScanBarcode } from 'lucide-react'
import { Link, useNavigate } from 'react-router'
import { Page } from '../../app/Page'
import { db } from '../../offline/db'
import type { Capture, CaptureStatus } from '../../offline/replica'
import { Badge, type BadgeProps, Button } from '../../ui'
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

function CaptureRow({ c }: { c: Capture }) {
  const Icon = kindIcon[c.kind]
  const [label, tone] = c.undoneAt ? (['Undone', 'neutral'] as const) : statusLabel[c.status]
  const at = new Date(c.purchasedAt ?? c.createdAt).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
  return (
    <li>
      <Link
        to={`/add/captures/${c.id}`}
        className="flex items-center gap-3 px-4 py-[11px] text-ink no-underline hover:bg-surface-2"
      >
        <span className="grid size-[38px] shrink-0 place-items-center rounded-[10px] bg-surface-2 text-ink-muted [&_svg]:size-[19px]">
          <Icon aria-hidden />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-semibold">
            {kindName[c.kind]}
            {c.storeText ? ` · ${c.storeText}` : ''}
          </span>
          <span className="text-[13px] text-ink-muted">
            {at} · {summaryText(c)}
          </span>
        </span>
        <Badge tone={tone}>{label}</Badge>
        <ChevronRight className="size-4 text-ink-muted" aria-hidden />
      </Link>
    </li>
  )
}

/** Recent captures with their status; receipts being read update live as their rows sync. */
export function CapturesPage() {
  const captures = useCaptures()
  const navigate = useNavigate()
  return (
    <Page title="Recent captures">
      {captures.length === 0 ? (
        <p className="t-body-sm m-0 text-ink-muted">
          Nothing captured yet. Receipts, typed lists and scans show up here.
        </p>
      ) : (
        <ul className="m-0 list-none rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
          {captures.map((c) => (
            <CaptureRow key={c.id} c={c} />
          ))}
        </ul>
      )}
      {import.meta.env.DEV && (
        <Button
          variant="secondary"
          className="self-start"
          onClick={async () => navigate(`/add/captures/${await loadSampleReceipt(db)}`)}
        >
          <FlaskConical aria-hidden />
          Load a sample receipt (dev)
        </Button>
      )}
    </Page>
  )
}
