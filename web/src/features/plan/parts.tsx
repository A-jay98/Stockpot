import { Check, Package, Snowflake, Users } from 'lucide-react'
import type { PlanEntry, PlanNoteKind } from '../../offline/replica'
import { Badge, cn } from '../../ui'
import { RecipeCover, RecipeTile, useIngredientIcon, useRecipeIcon } from '../recipes/look'
import { andList } from './labels'
import type { DemandLine } from './logic/demand'
import { type PlanWorld, resolveEntry } from './logic/world'
import { missingNames } from './view'

export const NOTE_ICONS: Record<PlanNoteKind, typeof Users> = {
  eating_out: Users,
  takeaway: Package,
  freezer: Snowflake,
  leftovers_eaten: Check,
}

/** The square that stands for an entry: the recipe's cover, a meal's colour, a note's icon. */
export function EntryTile({
  world,
  entry,
  size = 24,
  className,
}: {
  world: PlanWorld | undefined
  entry: Pick<PlanEntry, 'id' | 'kind' | 'noteKind' | 'mealId' | 'recipeId'>
  size?: number
  className?: string
}) {
  const found = world && entry.kind === 'cook' ? resolveEntry(world, entry) : undefined
  const recipeIcon = useRecipeIcon(found?.version)
  const iconOf = useIngredientIcon()
  const box = cn('size-10 shrink-0 overflow-hidden rounded-[11px]', className)
  if (entry.kind === 'note') {
    const Icon = NOTE_ICONS[entry.noteKind ?? 'eating_out']
    return (
      <span aria-hidden className={cn(box, 'grid place-items-center bg-surface-2 text-ink')}>
        <Icon className="size-5" />
      </span>
    )
  }
  if (found?.recipe)
    return (
      <RecipeCover
        recipeId={found.recipe.id}
        coverBlob={found.recipe.coverBlob}
        icon={recipeIcon}
        size={size}
        w={256}
        alt=""
        className={box}
      />
    )
  const key = found?.meal?.keyItems.find((i) => i.ingredient_id)
  return (
    <RecipeTile
      recipeId={entry.recipeId ?? entry.mealId ?? entry.id}
      icon={iconOf(key?.ingredient_id)}
      size={size}
      className={box}
    />
  )
}

/** "Have all", "Need feta and pasta" or "Just a name". */
export function NeedChip({ lines, light }: { lines: DemandLine[]; light: boolean }) {
  const missing = missingNames(lines)
  if (light && !lines.length) return <Badge>Just a name</Badge>
  if (missing.length)
    return (
      <Badge className="max-w-full">
        <span className="truncate">
          Need {missing.length < 3 ? andList(missing) : `${missing.length} of ${lines.length}`}
        </span>
      </Badge>
    )
  return (
    <Badge tone="fresh">
      <Check aria-hidden />
      Have all
    </Badge>
  )
}
