import { ArrowLeft, Check, Copy } from 'lucide-react'
import { type ReactNode, useEffect, useRef } from 'react'
import { Link } from 'react-router'
import { useOnline } from '../../pwa/useOnline'
import { Badge, Button, cn, toast } from '../../ui'
import { type AccessOverview, errorText, type Scope, useAccess } from './api'
import { inOrder, scopeText } from './scopes'

export const note = 't-body-sm m-0 text-ink-muted'
export const card = 'rounded-lg bg-surface shadow-card'

export function BackTo({ to, label }: { to: string; label: string }) {
  return (
    <Button asChild variant="secondary" size="icon" aria-label={label}>
      <Link to={to}>
        <ArrowLeft aria-hidden />
      </Link>
    </Button>
  )
}

/** One readable column, also on a wide screen. */
export function Column({ children }: { children: ReactNode }) {
  return <div className="flex w-full max-w-[640px] flex-col gap-4">{children}</div>
}

export function Heading({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <h2
      id={id}
      className="t-label m-0 flex min-h-6 items-center justify-between gap-2 px-1 text-ink-muted"
    >
      {children}
    </h2>
  )
}

export const NotRecommended = () => <Badge tone="soon">Not recommended</Badge>

/** What an app or key may do, in words. */
export function ScopeList({ scopes }: { scopes: readonly Scope[] }) {
  const known = inOrder(scopes)
  return (
    <ul
      aria-label="It can"
      className={cn(card, 'm-0 list-none p-0 [&>li+li]:border-t [&>li+li]:border-border')}
    >
      {known.length === 0 && <li className="px-4 py-3">Nothing in this version</li>}
      {known.map((s) => (
        <li key={s} className="flex items-start gap-3 px-4 py-3">
          <Check aria-hidden className="mt-0.5 size-5 shrink-0 text-fresh" />
          <span className="flex min-w-0 flex-col">
            <span className="font-semibold">{scopeText[s].name}</span>
            <span className="text-[13px] leading-5 text-ink-muted">{scopeText[s].detail}</span>
          </span>
        </li>
      ))}
    </ul>
  )
}

/** What to do, in order. */
export function Steps({ children }: { children: ReactNode }) {
  return <ol className={`${card} m-0 flex list-none flex-col gap-4 p-4`}>{children}</ol>
}

export function Step({
  n,
  title,
  action,
  children,
}: {
  n: number
  title: string
  /** Under the text: the button that does it. */
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <li className="grid grid-cols-[28px_minmax(0,1fr)] gap-2.5">
      <span
        aria-hidden
        className="grid size-[26px] place-items-center rounded-full bg-brand-soft text-[14px] font-bold text-brand"
      >
        {n}
      </span>
      <div className="flex flex-col gap-0.5">
        <b className="font-semibold">{title}</b>
        <span className={note}>{children}</span>
        {action && <div className="mt-2 flex flex-wrap gap-2">{action}</div>}
      </div>
    </li>
  )
}

/** Takes the focus when a step replaces the one before, so it isn't lost and gets read out. */
export function useFocused<T extends HTMLElement>(on = true) {
  const ref = useRef<T>(null)
  useEffect(() => {
    if (on) ref.current?.focus()
  }, [on])
  return ref
}

/** Copies and says so. The text itself never goes into the message. */
export async function copyText(label: string, text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast({ title: `${label} copied`, tone: 'success' })
  } catch {
    toast({ title: 'Copy failed. Select the text and copy it.', tone: 'error' })
  }
}

/**
 * Copies text that is still on its way. Safari only allows the clipboard straight from a tap, so
 * the copy starts now and waits for the text itself. False: this browser wouldn't.
 */
export async function copyLater(text: Promise<string>): Promise<boolean> {
  try {
    const blob = text.then((t) => new Blob([t], { type: 'text/plain' }))
    // When the browser refuses right away nobody else awaits this.
    blob.catch(() => {})
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
    return true
  } catch {
    return false
  }
}

function CopyButton({
  label,
  text,
  className,
}: {
  label: string
  text: string
  className?: string
}) {
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn('size-11 shrink-0', className)}
      aria-label={`Copy ${label}`}
      onClick={() => void copyText(label, text)}
    >
      <Copy aria-hidden />
    </Button>
  )
}

/** Addresses and ids to paste elsewhere, one per row. */
export function CopyRows({ rows }: { rows: { label: string; value: string | undefined }[] }) {
  return (
    <dl className={cn(card, 'm-0 [&>div+div]:border-t [&>div+div]:border-border')}>
      {rows.map(
        ({ label, value }) =>
          value && (
            <div key={label} className="flex min-h-14 items-center gap-2 py-1 pr-1 pl-4">
              <div className="min-w-0 flex-1">
                <dt className="text-[13px] leading-5 text-ink-muted">{label}</dt>
                <dd className="m-0 font-mono text-[12px] leading-[18px] [overflow-wrap:anywhere]">
                  {value}
                </dd>
              </div>
              <CopyButton label={label} text={value} />
            </div>
          ),
      )}
    </dl>
  )
}

/** A terminal block: dark in both themes, scrolls sideways, with its own copy button. */
export function Code({ label, children }: { label: string; children: string }) {
  return (
    <div className="relative rounded-md bg-[#0D1218] text-[#E6ECF2] ring-1 ring-border">
      <section
        // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard must reach it
        tabIndex={0}
        aria-label={label}
        className="overflow-x-auto rounded-md p-3.5 pr-12"
      >
        <pre className="m-0 w-max font-mono text-[12px] leading-[1.6]">{children}</pre>
      </section>
      <CopyButton
        label={label}
        text={children}
        className="absolute top-0 right-0 bg-[#0D1218] text-[#E6ECF2] hover:bg-white/10"
      />
    </div>
  )
}

/** A static key, to select or copy. Only for the component that just made it. */
export function KeyText({ children }: { children: string }) {
  return (
    <code
      data-testid="static-key"
      className="block rounded-md border-[1.5px] border-dashed border-brand bg-surface p-3.5 font-mono text-[14px] leading-[1.5] select-all [overflow-wrap:anywhere]"
    >
      {children}
    </code>
  )
}

/** Shows what came back from the server, or why it can't: these screens need a connection. */
export function WithAccess({ children }: { children: (o: AccessOverview) => ReactNode }) {
  const online = useOnline()
  const access = useAccess()
  if (!online)
    return <p className={note}>You're offline. Connected apps need a connection to show.</p>
  if (access.data) return children(access.data)
  if (access.isError)
    return (
      <div className="flex flex-col items-start gap-3">
        <p role="alert" className="t-body-sm m-0 text-expired">
          {errorText(access.error)}
        </p>
        <Button variant="secondary" onClick={() => void access.refetch()}>
          Try again
        </Button>
      </div>
    )
  return (
    <div role="status" aria-busy="true" className="min-h-40">
      <span className="sr-only">Loading</span>
    </div>
  )
}

/** One row of a list of ticks or a single choice, on a native input. */
export function Choice({
  type,
  name,
  checked,
  onChange,
  title,
  detail,
}: {
  type: 'checkbox' | 'radio'
  name: string
  checked: boolean
  onChange: (checked: boolean) => void
  title: string
  detail?: string
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 px-4 py-3">
      <input
        type={type}
        name={name}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 size-[22px] shrink-0 accent-brand"
      />
      <span className="flex min-w-0 flex-col">
        <span className="font-semibold [overflow-wrap:anywhere]">{title}</span>
        {detail && <span className="text-[13px] leading-5 text-ink-muted">{detail}</span>}
      </span>
    </label>
  )
}

export const choices = cn(
  card,
  'm-0 flex flex-col border-0 p-0 [&>label+label]:border-t [&>label+label]:border-border',
)
