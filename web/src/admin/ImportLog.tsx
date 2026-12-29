import { Badge, type BadgeProps, Dialog, DialogContent } from '../ui'
import { type AdminImportLogEntry, type AdminRecipeImport, useImportLog } from './recipes-api'
import { ErrorNote, formatTime } from './ui'

const outcomeTone: Record<string, BadgeProps['tone']> = {
  ok: 'fresh',
  skipped: 'soon',
  error: 'expired',
}

/** A long text behind a fold. */
export function Block({ label, text }: { label: string; text: string }) {
  return (
    <details className="rounded-md bg-surface-2">
      <summary className="cursor-pointer px-3 py-1.5 text-[13px] text-ink-muted">
        {label} · {text.length.toLocaleString()} chars
      </summary>
      <pre
        dir="auto"
        className="m-0 max-h-[50dvh] overflow-auto whitespace-pre-wrap break-words px-3 pb-3 font-mono text-[12px] leading-5"
      >
        {text}
      </pre>
    </details>
  )
}

function Entry({ e }: { e: AdminImportLogEntry }) {
  const meta = [
    e.provider && e.model ? `${e.provider} · ${e.model}` : e.provider,
    e.latencyMs != null ? `${e.latencyMs} ms` : null,
    e.cached ? 'cached' : null,
  ].filter(Boolean)
  return (
    <li className="flex flex-col gap-1.5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={outcomeTone[e.outcome] ?? 'neutral'}>{e.step}</Badge>
        <span className="text-[12.5px] text-ink-muted">
          try {e.attempt} · {formatTime(e.at)}
          {meta.length ? ` · ${meta.join(' · ')}` : ''}
        </span>
      </div>
      {e.detail ? (
        <p dir="auto" className="t-body-sm m-0 whitespace-pre-line">
          {e.detail}
        </p>
      ) : null}
      {e.request ? <Block label="Prompt" text={e.request} /> : null}
      {e.response ? <Block label="Reply" text={e.response} /> : null}
    </li>
  )
}

type LogQuery = {
  data?: AdminImportLogEntry[]
  error: unknown
  isPending: boolean
}

/** A step log (imports, receipt reads): each attempt's steps, prompts and raw replies. */
export function StepLogDialog({
  open,
  title,
  description,
  query,
  onClose,
}: {
  open: boolean
  title: string
  description: string
  query: LogQuery
  onClose: () => void
}) {
  const { data, error, isPending } = query
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      {open ? (
        <DialogContent title={title} description={description} className="max-w-[760px]">
          {error ? <ErrorNote error={error} /> : null}
          {isPending ? <p className="t-body-sm m-0 text-ink-muted">Loading…</p> : null}
          {data && data.length === 0 ? (
            <p className="t-body-sm m-0 text-ink-muted">
              Nothing logged for this one (it ran before the log existed, or the log was pruned).
            </p>
          ) : null}
          {data && data.length > 0 ? (
            <ol className="m-0 list-none p-0 [&>li+li]:border-t [&>li+li]:border-border">
              {data.map((e, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: log rows are append-only
                <Entry key={i} e={e} />
              ))}
            </ol>
          ) : null}
        </DialogContent>
      ) : null}
    </Dialog>
  )
}

/** What an import did, step by step: downloads, transcripts, prompts and raw AI replies. */
export function ImportLogDialog({
  item,
  onClose,
}: {
  item: AdminRecipeImport | null
  onClose: () => void
}) {
  const query = useImportLog(item?.id ?? null)
  return (
    <StepLogDialog
      open={item !== null}
      title="Import log"
      description={item ? `${item.kind} · ${item.input ?? item.id}` : ''}
      query={query}
      onClose={onClose}
    />
  )
}
