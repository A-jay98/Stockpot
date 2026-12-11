import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { ListItem, StateBadge } from '../../ui'
import { FoodIcon } from '../../ui/food-icons'
import type { StockRow } from './hooks'
import { amountLabel, expiryChip, foodState, isLow } from './status'

/** One stock row: icon, name, amount and place, and the state chip with its date. */
export function StockListItem({
  row,
  now,
  showPlace = true,
  wrap,
}: {
  row: StockRow
  now: string
  /** Off when the row sits under its place's heading. */
  showPlace?: boolean
  wrap?: (row: ReactNode) => ReactNode
}) {
  const { item } = row
  const state = foodState(item, now)
  const place = showPlace ? row.location?.name : undefined
  return (
    <ListItem
      asChild
      wrap={wrap}
      leading={<FoodIcon k={row.icon} size={22} />}
      title={row.name}
      subtitle={[amountLabel(item), place].filter(Boolean).join(' · ')}
      trailing={
        <>
          <StateBadge state={state}>{expiryChip(item, now)}</StateBadge>
          {isLow(item) && state !== 'low' && <StateBadge state="low" />}
        </>
      }
    >
      {/* Not draggable: a mouse swipe on a link would start a link drag instead. */}
      <Link to={`/kitchen/${item.id}`} draggable={false} />
    </ListItem>
  )
}
