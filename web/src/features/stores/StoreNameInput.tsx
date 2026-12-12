import { useMemo } from 'react'
import { Input } from '../../ui'
import { storeLook, suggestBrands } from './brands'
import { StoreBadge, StoreLogo } from './StoreChip'

type Props = {
  value: string
  onChange: (v: string) => void
  /** A suggestion was tapped: add the store under this name. */
  onPick: (name: string) => void
  /** Store names the household already has (not suggested again). */
  have: string[]
  placeholder?: string
  autoFocus?: boolean
  /** How many suggestions to show; with nothing typed, the local chains. */
  limit?: number
}

/**
 * A store name field that suggests well-known chains as you type, the ones near you first
 * (guessed from the phone's time zone), each with its logo.
 */
export function StoreNameInput({
  value,
  onChange,
  onPick,
  have,
  placeholder = 'Store name',
  autoFocus,
  limit = 6,
}: Props) {
  const picks = useMemo(() => suggestBrands(value, { skip: have, limit }), [value, have, limit])
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <Input
        aria-label="Store name"
        placeholder={placeholder}
        autoFocus={autoFocus}
        autoComplete="off"
        maxLength={100}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {picks.length > 0 && (
        <ul aria-label="Suggested stores" className="m-0 flex list-none flex-wrap gap-1.5 p-0">
          {picks.map((p) => {
            const store = { name: p.brand, color: null }
            const kind = value.trim() && p.kind && (
              <span className="font-normal text-[#555]">· {p.kind}</span>
            )
            return (
              <li key={p.brand}>
                {storeLook(store).logo ? (
                  // Logo brands show the logo itself, like their store chip.
                  <button
                    type="button"
                    aria-label={p.brand}
                    onClick={() => onPick(p.brand)}
                    className="flex h-8 items-center gap-1.5 rounded-full border border-border bg-white px-3 text-[13px] leading-none font-semibold whitespace-nowrap text-[#111]"
                  >
                    <StoreLogo store={store} height={15} max={22} />
                    {kind}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onPick(p.brand)}
                    className="flex h-8 items-center gap-1.5 rounded-full border border-border bg-surface pr-3 pl-1 text-[13px] leading-none font-semibold whitespace-nowrap text-ink"
                  >
                    <StoreBadge store={store} size={22} />
                    {p.brand}
                    {kind && <span className="font-normal text-ink-muted">· {p.kind}</span>}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
