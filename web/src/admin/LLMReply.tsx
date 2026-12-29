import type { ReactNode } from 'react'

/** Values that say nothing: features ask for "", [] and 0 when the model is unsure. */
function isEmpty(v: unknown): boolean {
  if (v === null || v === undefined || v === '' || v === 0) return true
  if (Array.isArray(v)) return v.every(isEmpty)
  if (typeof v === 'object') return Object.values(v).every(isEmpty)
  return false
}

const label = (key: string) => {
  const s = key.replaceAll('_', ' ')
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function scalar(key: string, v: unknown): string {
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (key === 'confidence' && typeof v === 'number') return `${Math.round(v * 100)}%`
  return String(v)
}

const short = (x: unknown) => typeof x === 'number' || (typeof x === 'string' && x.length <= 24)

/** `{ fridge: 3, freezer: 60 }` → "fridge 3, freezer 60"; undefined when it needs its own lines. */
function inline(v: object): string | undefined {
  if (Array.isArray(v)) {
    const items = v.filter((x) => !isEmpty(x))
    return items.length <= 6 && items.every(short) ? items.join(', ') : undefined
  }
  const entries = Object.entries(v).filter(([, x]) => !isEmpty(x))
  if (entries.length > 4 || !entries.some(([, x]) => typeof x === 'number')) return undefined
  if (!entries.every(([, x]) => short(x))) return undefined
  return entries.map(([k, x]) => `${k.replaceAll('_', ' ')} ${x}`).join(', ')
}

function Value({ k, v, names }: { k: string; v: unknown; names: Record<string, string> }) {
  if (Array.isArray(v)) {
    const line = inline(v)
    if (line !== undefined) return line
    const items = v.filter((x) => !isEmpty(x))
    return (
      <ul className="m-0 flex list-disc flex-col gap-1 pl-4.5">
        {items.map((x, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a stored reply never changes
          <li key={i}>
            <Value k={k} v={x} names={names} />
          </li>
        ))}
      </ul>
    )
  }
  if (typeof v === 'object' && v !== null) {
    return inline(v) ?? <Fields v={v as Record<string, unknown>} names={names} />
  }
  return <span className="whitespace-pre-wrap break-words">{scalar(k, v)}</span>
}

function Fields({ v, names }: { v: Record<string, unknown>; names: Record<string, string> }) {
  const ref = typeof v.ref === 'string' ? (names[v.ref] ?? v.ref) : undefined
  const entries = Object.entries(v).filter(
    ([k, x]) => k !== 'ref' && (k === 'confidence' || !isEmpty(x)),
  )
  const nested = (x: unknown) => typeof x === 'object' && x !== null && inline(x) === undefined
  return (
    <div className="flex flex-col gap-0.5">
      {ref && <strong dir="auto">{ref}</strong>}
      {entries.map(([k, x]) => (
        <div key={k} dir="auto" className={nested(x) ? 'flex flex-col' : ''}>
          <span className="text-ink-muted">{label(k)}:</span>{' '}
          {nested(x) && !Array.isArray(x) ? (
            <div className="pl-3">
              <Value k={k} v={x} names={names} />
            </div>
          ) : (
            <Value k={k} v={x} names={names} />
          )}
        </div>
      ))}
      {entries.length === 0 && <span className="text-ink-muted">Nothing filled in</span>}
    </div>
  )
}

/**
 * A model's reply for people: JSON as labelled lines without the fields it left empty, refs as
 * the names they stand for, and text as it is. The exact reply is in the full log.
 */
export function ReadableReply({
  reply,
  names,
}: {
  reply: string
  names: Record<string, string>
}): ReactNode {
  let v: unknown
  try {
    v = JSON.parse(reply)
  } catch {
    v = undefined
  }
  if (typeof v !== 'object' || v === null) {
    return (
      <span dir="auto" className="whitespace-pre-wrap break-words">
        {reply}
      </span>
    )
  }
  if (isEmpty(v)) return <span className="text-ink-muted">An empty answer</span>
  // {"items": […]}: the wrapper says nothing.
  const only = Array.isArray(v) ? [v] : Object.values(v)
  if (only.length === 1 && Array.isArray(only[0]) && only[0].every((x) => typeof x === 'object')) {
    return (
      <div className="flex flex-col gap-2.5">
        {only[0].map((x, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a stored reply never changes
          <Value key={i} k="" v={x} names={names} />
        ))}
      </div>
    )
  }
  return <Value k="" v={v} names={names} />
}

/** JSON indented, anything else as it is. */
export function pretty(text: string) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}
