import { Sparkles } from 'lucide-react'
import { Link } from 'react-router'
import { Page } from '../../app/Page'
import { Button } from '../../ui'
import { type WhatsNewEntry, whatsNew } from './registry'

function dateOf(id: string) {
  const d = new Date(`${id.slice(0, 10)}T12:00:00`)
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

/** One What's new card. `onLink` lets a sheet close itself when the link is followed. */
export function WhatsNewCard({
  entry,
  unread,
  onLink,
}: {
  entry: WhatsNewEntry
  unread?: boolean
  onLink?: () => void
}) {
  return (
    <li className="flex flex-col gap-1 rounded-lg bg-surface p-3.5 shadow-card">
      <span className="flex items-center gap-2">
        {unread && (
          <span className="size-2 shrink-0 rounded-full bg-brand">
            <span className="sr-only">New</span>
          </span>
        )}
        <span className="flex-1 font-semibold">{entry.title}</span>
        <time className="text-xs text-ink-muted" dateTime={entry.id.slice(0, 10)}>
          {dateOf(entry.id)}
        </time>
      </span>
      <span className="t-body-sm text-ink-muted">{entry.body}</span>
      {entry.link && (
        <Button asChild variant="link" size="sm" className="self-start">
          <Link to={entry.link.to} onClick={onLink}>
            {entry.link.label}
          </Link>
        </Button>
      )}
    </li>
  )
}

/** Inside the notifications sheet: the entries that were unread when it opened. */
export function WhatsNewSection({
  entries,
  onLink,
}: {
  entries: WhatsNewEntry[]
  onLink: () => void
}) {
  if (entries.length === 0) return null
  return (
    <section aria-label="What's new" className="flex flex-col gap-2">
      <h3 className="t-label m-0 flex items-center gap-1.5 text-brand">
        <Sparkles aria-hidden className="size-4" />
        What’s new
      </h3>
      <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
        {entries.map((e) => (
          <WhatsNewCard key={e.id} entry={e} unread onLink={onLink} />
        ))}
      </ul>
    </section>
  )
}

/** Settings → What's new: every entry, newest first. */
export function WhatsNewPage() {
  return (
    <Page title="What’s new">
      <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
        {whatsNew.map((e) => (
          <WhatsNewCard key={e.id} entry={e} />
        ))}
      </ul>
    </Page>
  )
}
