import { useParams, useSearchParams } from 'react-router'
import { Page } from '../../app/Page'
import { ReadAgain } from '../receipts/ReadAgain'
import { ReceiptPhotos } from '../receipts/ReceiptPhotos'
import { ReceiptReview } from '../receipts/ReceiptReview'
import { useCapture, useCaptureLines } from './hooks'
import { CaptureReview } from './review/CaptureReview'

const waiting: Record<string, string> = {
  queued: 'Waiting to be read…',
  reading: 'Reading the receipt…',
  matching: 'Matching lines to your products…',
  waiting_quota: 'Waiting for AI quota; it will be read when there is some.',
}

/** One capture: its live status while it is read, then the review list. */
export function CapturePage() {
  const { id } = useParams()
  const [params] = useSearchParams()
  const capture = useCapture(id)
  const lines = useCaptureLines(id)
  if (capture === undefined) return <Page title="Check and add" />
  if (capture === null)
    return (
      <Page title="Check and add">
        <p className="t-body-sm m-0 text-ink-muted">
          This capture isn't here (yet). It may still be syncing.
        </p>
      </Page>
    )
  const pending = waiting[capture.status]
  const receipt = capture.kind === 'receipt'
  return (
    <Page title={receipt ? 'Receipt' : 'Check and add'}>
      {receipt && !lines.length && <ReceiptPhotos refs={capture.blobRefs} />}
      {pending && !lines.length ? (
        <p
          className="t-body-sm m-0 rounded-lg bg-surface p-4 text-ink-muted shadow-card"
          role="status"
        >
          {pending}
        </p>
      ) : capture.status === 'cancelled' ? (
        <p className="t-body-sm m-0 text-ink-muted">This capture was cancelled.</p>
      ) : receipt ? (
        lines.length > 0 && (
          <ReceiptReview
            capture={capture}
            lines={lines}
            openLine={params.get('line') ?? undefined}
          />
        )
      ) : (
        <CaptureReview capture={capture} lines={lines} openLine={params.get('line') ?? undefined} />
      )}
      {(capture.status === 'needs_input' || capture.status === 'failed') && !lines.length && (
        <>
          <p className="t-body-sm m-0 text-ink-muted">
            {capture.error?.detail ?? 'This one needs you.'}
          </p>
          <ReadAgain capture={capture} />
        </>
      )}
    </Page>
  )
}
