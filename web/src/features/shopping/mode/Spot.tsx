import { Archive, type LucideIcon, Refrigerator, Snowflake, Warehouse } from 'lucide-react'
import type { Location, LocationKind } from '../../../offline/replica'
import { nextSpot } from './finish'

const spotIcons: Record<LocationKind, LucideIcon> = {
  fridge: Refrigerator,
  freezer: Snowflake,
  pantry: Archive,
  other: Warehouse,
}

export const SpotIcon = ({ kind, className }: { kind?: LocationKind; className?: string }) => {
  const Icon = spotIcons[kind ?? 'other']
  return <Icon aria-hidden className={className} />
}

/** A tappable spot chip: each tap moves the item to the next spot. */
export function SpotChip({
  location,
  locations,
  what,
  onChange,
}: {
  location?: Location
  locations: Location[]
  what: string
  onChange: (id: string) => void
}) {
  return (
    <button
      type="button"
      aria-label={`Change spot for ${what} (${location?.name ?? 'usual spot'})`}
      onClick={() => onChange(nextSpot(locations, location?.id ?? ''))}
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-surface px-2.5 py-1 text-[12px] font-semibold text-ink"
    >
      <SpotIcon kind={location?.kind} className="size-3.5" />
      {location?.name ?? 'Usual spot'}
    </button>
  )
}
