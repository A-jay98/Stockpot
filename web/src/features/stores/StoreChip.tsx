import type { ComponentProps } from 'react'
import { cn } from '../../ui'
import { logoBox, storeLook } from './brands'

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
        className="inline-flex shrink-0 items-center justify-center rounded-[4px] bg-white px-1"
        style={{ height: size }}
      >
        <StoreLogo store={store} height={size * 0.55} max={size * 0.8} />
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

/**
 * A brand's full logo (drawn for a light background), sized by `logoBox` so every brand looks about
 * as big as a `height`-tall 4:1 wordmark.
 */
export function StoreLogo({
  store,
  height = 18,
  max,
  className,
}: {
  store: StoreLike
  height?: number
  /** Tallest a narrow logo may get; defaults to 1.4 × height. */
  max?: number
  className?: string
}) {
  const look = storeLook(store)
  if (!look.logo) return null
  const box = logoBox(look.logoAspect ?? 4, height, max, look.logoOptical)
  return (
    <img
      src={look.logo}
      alt=""
      aria-hidden
      draggable={false}
      data-brand={look.brand}
      className={cn('block shrink-0 select-none', className)}
      style={box}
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
          'flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-border bg-white px-3 text-[13px] leading-none font-semibold whitespace-nowrap text-[#111]',
          className,
        )}
        style={
          pressed
            ? { ...style, borderColor: look.bg, boxShadow: `inset 0 0 0 1px ${look.bg}` }
            : style
        }
        {...rest}
      >
        <StoreLogo store={store} height={15} max={22} />
        {look.rest && <span aria-hidden>{look.rest}</span>}
      </button>
    )
  return (
    <button
      type="button"
      aria-pressed={pressed}
      className={cn(
        'flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface pr-3 pl-1 text-[13px] leading-none font-semibold whitespace-nowrap text-ink',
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
