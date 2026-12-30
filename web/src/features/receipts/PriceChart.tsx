import { type MouseEvent, useEffect, useRef, useState } from 'react'
import { money } from './logic'
import { type Price, priceTicks, storeKey } from './prices'

const H = 172
const pad = { left: 46, right: 14, top: 10, bottom: 26 }
const DAY = 86_400_000

const tickDate = (ms: number, long: boolean) =>
  new Date(ms).toLocaleDateString(
    undefined,
    long ? { month: 'short', year: 'numeric' } : { month: 'short', day: 'numeric' },
  )

/**
 * Prices over time: the followed store's as a line, the other stores' as quiet dots, money-off
 * prices hollow. Hovering, focusing or tapping a dot picks it; the page shows its details. The
 * list under it holds the same numbers.
 */
export function PriceChart({
  prices,
  follow,
  picked,
  onPick,
  storeName,
  perLabel,
}: {
  prices: Price[]
  follow: string
  picked: string | null
  onPick: (p: Price) => void
  storeName: (p: Price) => string
  perLabel: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(326)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => el.clientWidth && setW(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const time = (p: Price) => Date.parse(p.at)
  const per = (p: Price) => p.per as number
  const last = Math.max(...prices.map(time))
  const first = Math.min(...prices.map(time), last - 14 * DAY)
  const ticks = priceTicks(Math.min(...prices.map(per)), Math.max(...prices.map(per)))
  const lo = ticks[0] as number
  const hi = ticks.at(-1) as number
  const x = (ms: number) => pad.left + ((w - pad.left - pad.right) * (ms - first)) / (last - first)
  const y = (c: number) => pad.top + (H - pad.top - pad.bottom) * (1 - (c - lo) / (hi - lo))
  const mine = prices.filter((p) => storeKey(p) === follow).sort((a, b) => time(a) - time(b))
  // The followed store on top, the picked dot above all.
  const drawn = [...prices].sort(
    (a, b) =>
      Number(a.line.id === picked) - Number(b.line.id === picked) ||
      Number(storeKey(a) === follow) - Number(storeKey(b) === follow),
  )
  // Dots close together overlap, so a tap goes to the nearest one.
  const nearest = (e: MouseEvent, own: Price) => {
    const r = box.current?.getBoundingClientRect()
    if (!r?.width || !e.detail) return own // from the keyboard
    return closest(e.clientX - r.left, e.clientY - r.top)
  }
  const closest = (px: number, py: number) => {
    const d = (p: Price) => Math.hypot(x(time(p)) - px, y(per(p)) - py)
    return prices.reduce((a, b) => (d(b) < d(a) ? b : a))
  }
  const dates = [first, (first + last) / 2, last]
  const long = last - first > 300 * DAY

  return (
    <div ref={box} className="relative w-full" style={{ height: H }}>
      <svg aria-hidden="true" width={w} height={H} className="absolute inset-0 block">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.left} x2={w - pad.right} y1={y(t)} y2={y(t)} stroke="var(--surface-2)" />
            <text x={0} y={y(t) + 4} className="tabular fill-ink-muted text-[12px]">
              {money(t)}
            </text>
          </g>
        ))}
        {dates.map((d, i) => (
          <text
            key={d}
            x={i === 0 ? pad.left : i === 2 ? w - 2 : x(d)}
            y={H - 4}
            textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}
            className="fill-ink-muted text-[12px]"
          >
            {tickDate(d, long)}
          </text>
        ))}
        <polyline
          fill="none"
          stroke="var(--brand)"
          strokeWidth={2}
          strokeLinejoin="round"
          points={mine.map((p) => `${x(time(p))},${y(per(p))}`).join(' ')}
        />
        {drawn.map((p) => {
          const on = storeKey(p) === follow
          const color = on ? 'var(--brand)' : 'var(--ink-muted)'
          return (
            <circle
              key={p.line.id}
              cx={x(time(p))}
              cy={y(per(p))}
              r={p.line.id === picked ? 7 : on ? 5 : 4}
              fill={p.off ? 'var(--surface)' : color}
              stroke={p.off ? color : 'var(--surface)'}
              strokeWidth={2}
            />
          )
        })}
      </svg>
      {drawn.map((p) => (
        <button
          key={p.line.id}
          type="button"
          aria-pressed={p.line.id === picked}
          aria-label={`${storeName(p)}, ${new Date(p.at).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })}, ${money(per(p))} ${perLabel}${p.off ? ', on sale' : ''}`}
          onClick={(e) => onPick(nearest(e, p))}
          onFocus={(e) => e.currentTarget.matches(':focus-visible') && onPick(p)}
          onPointerMove={(e) => {
            const r = box.current?.getBoundingClientRect()
            if (e.pointerType === 'mouse' && r)
              onPick(closest(e.clientX - r.left, e.clientY - r.top))
          }}
          className="absolute size-9 -translate-x-1/2 -translate-y-1/2 rounded-full border-0 bg-transparent p-0"
          style={{ left: x(time(p)), top: y(per(p)) }}
        />
      ))}
    </div>
  )
}
