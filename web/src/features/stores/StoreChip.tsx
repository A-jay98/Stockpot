import type { ComponentProps } from 'react'
import { cn } from '../../ui'
import { storeLook } from './brands'

type StoreLike = { name: string; color: string | null }

/** A store's badge: its full logo on a white plate, else a round glyph or monogram on the brand colour. */
export function StoreBadge({
  store,
  size = 18,
  ringed = false,
  labelled = false,
}: {
  store: StoreLike
  size?: number
  /** Outline it, for a badge on its own brand colour. */
  ringed?: boolean
  /** Name the brand to screen readers, where the text beside a logo badge leaves it out. */
  labelled?: boolean
}) {
  const look = storeLook(store)
  if (look.logo)
    return (
      <span
        {...(labelled ? { role: 'img', 'aria-label': look.brand } : { 'aria-hidden': true })}
        className="inline-flex shrink-0 items-center rounded-[4px] bg-white px-1"
        style={{ height: size }}
      >
        <StoreLogo store={store} height={Math.round(size * 0.75)} />
      </span>
    )
  return (
    <span
      aria-hidden
      data-brand={look.brand}
      className="inline-grid shrink-0 place-items-center overflow-hidden rounded-full font-bold leading-none"
      style={{
        width: size,
        height: size,
        background: look.bg,
        color: look.fg,
        fontSize: Math.round(size * (look.mono.length > 2 ? 0.34 : 0.46)),
        boxShadow: ringed ? `0 0 0 1.5px ${look.fg}` : undefined,
      }}
    >
      {look.path ? (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          width={size * 0.66}
          height={size * 0.66}
          fill="currentColor"
        >
          <path d={look.path} />
        </svg>
      ) : (
        look.mono
      )}
    </span>
  )
}

/** A brand's full logo on a white plate (logos are drawn for a light background). */
export function StoreLogo({
  store,
  height = 18,
  className,
}: {
  store: StoreLike
  height?: number
  className?: string
}) {
  const look = storeLook(store)
  if (!look.logo) return null
  return (
    <img
      src={look.logo}
      alt=""
      aria-hidden
      draggable={false}
      data-brand={look.brand}
      className={cn('block w-auto shrink-0 select-none', className)}
      style={{ height, maxWidth: height * 5 }}
    />
  )
}

type ChipProps = Omit<ComponentProps<'button'>, 'type'> & { store: StoreLike; pressed: boolean }

/**
 * A toggle chip themed after the store. A brand with a full logo shows the logo itself (plus any
 * extra words of the name, "Burnaby"), outlined in its colour when on; others show their badge and
 * name, filled with their colour when on.
 */
export function StoreChip({ store, pressed, className, style, ...rest }: ChipProps) {
  const look = storeLook(store)
  if (look.logo)
    return (
      <button
        type="button"
        aria-pressed={pressed}
        aria-label={store.name}
        className={cn(
          'flex h-8 items-center gap-1.5 rounded-full border border-border bg-white px-3 text-[13px] font-semibold text-[#111]',
          className,
        )}
        style={
          pressed ? { ...style, borderColor: look.bg, boxShadow: `0 0 0 1.5px ${look.bg}` } : style
        }
        {...rest}
      >
        <StoreLogo store={store} height={20} />
        {look.rest && <span aria-hidden>{look.rest}</span>}
      </button>
    )
  return (
    <button
      type="button"
      aria-pressed={pressed}
      className={cn(
        'flex items-center gap-1.5 rounded-full border border-border bg-surface py-1 pr-3 pl-1 text-[13px] font-semibold text-ink',
        className,
      )}
      style={
        pressed ? { ...style, background: look.bg, borderColor: look.bg, color: look.fg } : style
      }
      {...rest}
    >
      <StoreBadge store={store} size={22} ringed={pressed} />
      {store.name}
    </button>
  )
}
