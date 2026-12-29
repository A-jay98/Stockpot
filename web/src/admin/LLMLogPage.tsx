import { Check, Copy, FileSearch, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router'
import { Badge, Button, cn, Dialog, DialogContent, Segmented, toast } from '../ui'
import {
  type LLMLogDetail,
  type LLMLogEntry,
  type LLMLogFilters,
  useLLMLog,
  useLLMLogEntry,
} from './api'
import { Block } from './ImportLog'
import { pretty, ReadableReply } from './LLMReply'
import { featureTitle, llmFeatures } from './llm-features'
import {
  AdminPage,
  compactField,
  ErrorNote,
  FilterBar,
  formatTime,
  LoadMore,
  number,
  useDebounced,
  useUrlState,
} from './ui'

const failure: Record<LLMLogEntry['status'], string | undefined> = {
  ok: undefined,
  bad_output: 'The reply could not be used',
  unavailable: 'Nobody could answer',
  deferred: 'Put off, to keep quota for people',
  cancelled: 'Cancelled before an answer came',
  error: 'Something went wrong',
}

const keys = ['q', 'deep', 'feature', 'show', 'id'] as const

/** Every question put to the LLM and what came back, as a chat; the full log is one tap away. */
export function LLMLogPage() {
  const [url, setUrl] = useUrlState(keys)
  const filters: LLMLogFilters = {
    q: url.q || undefined,
    deep: url.deep ? true : undefined,
    feature: url.feature || undefined,
    problems: url.show === 'problems' ? true : undefined,
  }
  const log = useLLMLog(filters)
  const entries = log.data?.pages.flatMap((p) => p.items) ?? []
  const [q, setQ] = useDebounced(url.q, (v) => setUrl({ q: v }))
  const filtered = Object.values(filters).some(Boolean)

  return (
    <AdminPage
      title="LLM log"
      intro="What Stockpot asked and what came back, newest first. Open the full log for the exact prompt and raw request."
    >
      <FilterBar>
        <input
          type="search"
          aria-label="Search the log"
          placeholder="Search, e.g. pigs in a blanket"
          className={cn(compactField, 'min-w-0 flex-1 basis-56')}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select
          aria-label="Feature"
          className={cn(compactField, 'max-w-full')}
          value={url.feature}
          onChange={(e) => setUrl({ feature: e.target.value })}
        >
          <option value="">All features</option>
          {llmFeatures.map((f) => (
            <option key={f.name} value={f.name}>
              {f.title}
            </option>
          ))}
          <option value="admin_test">Test prompt</option>
        </select>
        <Segmented
          aria-label="Show"
          className="w-full sm:w-56"
          value={url.show === 'problems' ? 'problems' : 'all'}
          onValueChange={(v) => setUrl({ show: v === 'all' ? '' : v })}
          options={[
            { value: 'all', label: 'All' },
            { value: 'problems', label: 'Problems' },
          ]}
        />
        <label className="flex h-9 items-center gap-1.5 text-[13px] text-ink-muted">
          <input
            type="checkbox"
            checked={!!url.deep}
            onChange={(e) => setUrl({ deep: e.target.checked ? '1' : '' })}
          />
          Search full prompts too
        </label>
      </FilterBar>

      {log.error && <ErrorNote error={log.error} />}
      {log.isSuccess && entries.length === 0 && (
        <p className="m-0 text-ink-muted">
          {filtered ? 'Nothing matches.' : 'Nothing asked yet. New requests show up here.'}
        </p>
      )}
      <ol
        aria-label="LLM requests"
        aria-busy={log.isFetching}
        className="m-0 flex list-none flex-col gap-4 p-0"
      >
        {entries.map((e) => (
          <Exchange key={e.id} e={e} onOpen={() => setUrl({ id: String(e.id) })} />
        ))}
      </ol>
      <LoadMore
        hasMore={log.hasNextPage}
        loading={log.isFetchingNextPage}
        onClick={() => void log.fetchNextPage()}
      />
      <FullLog
        id={/^[1-9]\d*$/.test(url.id) ? Number(url.id) : null}
        onClose={() => setUrl({ id: '' })}
      />
    </AdminPage>
  )
}

const bubble = 'max-w-[92%] rounded-lg px-3.5 py-2.5 text-[14px] leading-5 sm:max-w-[80%]'

/** The server writes times in UTC; people read their own. */
const localTimes = (s: string) =>
  s.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/g, (t) => formatTime(t))

function meta(e: LLMLogEntry) {
  return [
    formatTime(e.time),
    e.cached
      ? 'from the cache'
      : e.latencyMs >= 100
        ? `${(e.latencyMs / 1000).toFixed(1)} s`
        : null,
    e.background ? 'background' : e.userName,
  ]
    .filter(Boolean)
    .join(' · ')
}

function Exchange({ e, onOpen }: { e: LLMLogEntry; onOpen: () => void }) {
  const failed = failure[e.status]
  const missed = e.attempts.filter((a) => a.status !== 'ok')
  return (
    <li
      aria-label={e.ask}
      className="flex flex-col gap-2 rounded-lg bg-surface p-3.5 shadow-card sm:p-4"
    >
      <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink-muted">
        <Badge tone={e.problem ? 'expired' : 'brand'}>{featureTitle(e.feature)}</Badge>
        <span>{meta(e)}</span>
      </div>

      <div dir="auto" className={cn(bubble, 'self-end rounded-br-none bg-brand-soft')}>
        <Clamp text={e.ask}>
          <span className="whitespace-pre-wrap break-words">{e.ask}</span>
        </Clamp>
      </div>

      {missed.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-0.5 self-center p-0 text-center text-[12.5px] text-ink-muted">
          {missed.map((a, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: attempts are stored in order
            <li key={i} className="break-words">
              {a.provider} {a.status === 'skipped' ? 'skipped' : 'failed'}
              {a.error && `: ${localTimes(a.error)}`}
            </li>
          ))}
        </ul>
      )}

      {failed && (
        <div className={cn(bubble, 'self-start rounded-bl-none bg-expired-bg text-expired')}>
          <strong>{failed}</strong>
          {missed.length === 0 && e.error && <span className="break-words">: {e.error}</span>}
        </div>
      )}
      {e.reply && (
        <div className={cn(bubble, 'self-start rounded-bl-none bg-surface-2')}>
          {(e.provider || e.model) && (
            <div className="mb-1 text-[12px] font-semibold text-ink-muted">
              {e.model || e.provider}
            </div>
          )}
          <Clamp text={e.reply}>
            <ReadableReply reply={e.reply} names={e.names} />
          </Clamp>
        </div>
      )}

      {e.notes.length > 0 && (
        <ul
          aria-label="What came of it"
          className="m-0 flex list-none flex-col gap-1 p-0 text-[13.5px]"
        >
          {e.notes.map((n, i) => (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: notes are only ever appended
              key={i}
              dir="auto"
              className={cn(
                'flex items-start gap-1.5 [&_svg]:mt-0.5 [&_svg]:size-4 [&_svg]:shrink-0',
                n.ok ? 'text-fresh' : 'text-expired',
              )}
            >
              {n.ok ? <Check aria-label="Used" /> : <TriangleAlert aria-label="Not used" />}
              <span className="min-w-0 break-words">{n.text}</span>
            </li>
          ))}
        </ul>
      )}

      <Button variant="ghost" size="sm" className="self-start" onClick={onOpen}>
        <FileSearch aria-hidden />
        Full log
      </Button>
    </li>
  )
}

/** Long content folds, so one recipe doesn't push everything else away. */
function Clamp({ text, children }: { text: string; children: React.ReactNode }) {
  const long = text.length > 900 || text.split('\n').length > 14
  const [open, setOpen] = useState(false)
  if (!long) return children
  return (
    <>
      <div className={cn(!open && 'max-h-60 overflow-hidden mask-b-from-70%')}>{children}</div>
      <button
        type="button"
        className="mt-1 border-0 bg-transparent p-0 text-[13px] font-semibold text-brand"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? 'Show less' : 'Show all'}
      </button>
    </>
  )
}

function FullLog({ id, onClose }: { id: number | null; onClose: () => void }) {
  const { data, error, isPending } = useLLMLogEntry(id)
  return (
    <Dialog open={id !== null} onOpenChange={(o) => !o && onClose()}>
      {id !== null ? (
        <DialogContent
          title="Full log"
          description={data ? `${featureTitle(data.entry.feature)} · ${meta(data.entry)}` : ''}
          className="max-w-[860px]"
        >
          {error ? <ErrorNote error={error} /> : null}
          {isPending ? <p className="t-body-sm m-0 text-ink-muted">Loading…</p> : null}
          {data ? <Detail d={data} /> : null}
        </DialogContent>
      ) : null}
    </Dialog>
  )
}

const roleLabel: Record<string, string> = {
  system: 'Instructions (system)',
  user: 'Stockpot (user)',
  assistant: 'Earlier reply (assistant)',
}

function Heading({ children }: { children: React.ReactNode }) {
  return <h3 className="t-label m-0 mt-2 text-ink-muted">{children}</h3>
}

function Detail({ d }: { d: LLMLogDetail }) {
  const e = d.entry
  const limits = [
    `feature ${e.feature}`,
    d.maxTokens && `max tokens ${number.format(d.maxTokens)}`,
    d.temperature != null && `temperature ${d.temperature}`,
    d.pinnedProvider && `only ${d.pinnedProvider}`,
    `${number.format(e.tokensIn)} tokens in / ${number.format(e.tokensOut)} out`,
  ].filter(Boolean)
  const copy = () =>
    navigator.clipboard.writeText(JSON.stringify(d, null, 2)).then(
      () => toast({ title: 'Copied the whole entry', tone: 'success' }),
      () => toast({ title: 'Could not copy', tone: 'error' }),
    )
  return (
    <div className="flex flex-col gap-2">
      <p className="t-body-sm m-0 text-ink-muted">
        {limits.join(' · ')}
        {e.requestId && (
          <>
            {' · '}
            <Link to={`/admin/logs?level=debug&requestId=${e.requestId}`}>server log lines</Link>
          </>
        )}
      </p>
      {e.error && <p className="t-body-sm m-0 break-words text-expired">{e.error}</p>}

      <Heading>Prompt</Heading>
      {d.messages.map((m, i) => (
        <Block
          // biome-ignore lint/suspicious/noArrayIndexKey: a stored prompt never changes
          key={i}
          label={`${roleLabel[m.role] ?? m.role}${m.images ? ` · ${m.images} pictures` : ''}`}
          text={pretty(m.text)}
        />
      ))}
      {d.schema !== undefined && (
        <Block
          label={`Reply format${d.schemaName ? ` (${d.schemaName})` : ''}`}
          text={JSON.stringify(d.schema, null, 2)}
        />
      )}
      {e.reply && (
        <>
          <Heading>Reply</Heading>
          <Block label="Exact reply" text={pretty(e.reply)} />
        </>
      )}

      <Heading>Providers tried</Heading>
      {e.attempts.length === 0 && (
        <p className="t-body-sm m-0 text-ink-muted">
          {e.cached ? 'None: answered from the cache.' : 'None.'}
        </p>
      )}
      {e.attempts.map((a, i) => {
        const body = d.bodies[i]
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: attempts are stored in order
          <section key={i} aria-label={a.provider} className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              <Badge
                tone={a.status === 'ok' ? 'fresh' : a.status === 'skipped' ? 'neutral' : 'expired'}
              >
                {a.status.replaceAll('_', ' ')}
              </Badge>
              <span className="font-semibold">{a.provider}</span>
              {a.model && <code className="font-mono text-xs text-ink-muted">{a.model}</code>}
              {a.status !== 'skipped' && (
                <span className="text-ink-muted">{number.format(a.latencyMs)} ms</span>
              )}
            </div>
            {a.error && <p className="t-body-sm m-0 break-words text-ink-muted">{a.error}</p>}
            {body?.request && <Block label="Raw request" text={pretty(body.request)} />}
            {body?.response && <Block label="Raw response" text={pretty(body.response)} />}
          </section>
        )
      })}
      <Button variant="secondary" size="sm" className="mt-2 self-start" onClick={() => void copy()}>
        <Copy aria-hidden />
        Copy everything
      </Button>
    </div>
  )
}
