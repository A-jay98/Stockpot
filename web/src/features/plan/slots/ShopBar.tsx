import { Check, ListChecks, ListPlus } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useNavigate } from 'react-router'
import { db } from '../../../offline/db'
import { dispatch } from '../../../offline/outbox'
import { Button, cn, Sheet, SheetContent, toast } from '../../../ui'
import { FoodIcon } from '../../../ui/food-icons'
import { useProductStats, useProducts } from '../../catalog/hooks'
import { foodIconFor, useIconLookup } from '../../catalog/icons'
import { useShoppingItems, useShoppingLists } from '../../shopping/hooks'
import { behind } from '../logic/listDiff'
import {
  buttonLabel,
  checkText,
  haveNote,
  planAmount,
  reason,
  type ShopContext,
  shopCommands,
  ticked,
} from '../shop'
import type { PlanData } from '../types'

/** The plan page's shopping bar: what the default list is missing, and the sheet that adds it. */
export function ShopBar({ plan }: { plan: PlanData }) {
  const list = useShoppingLists()[0]
  const items = useShoppingItems(list?.id)
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const n = behind(plan.diff)
  const onList = items.some((i) => i.origin === 'plan')
  if (!list || (!n && !onList && !open)) return null

  const text = !n
    ? 'Everything is on the List'
    : onList
      ? `The List is ${n} ${n === 1 ? 'change' : 'changes'} behind`
      : `${n} ${n === 1 ? 'thing' : 'things'} to buy`
  const Icon = n ? ListPlus : ListChecks
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      {(n > 0 || onList) && (
        <div className="sticky bottom-3 z-10 flex items-center gap-3 rounded-[14px] border border-border bg-surface px-3.5 py-2.5 shadow-card">
          <Icon aria-hidden className="size-5 shrink-0 text-brand" />
          <span className="min-w-0 flex-1 font-semibold">{text}</span>
          <Button size="sm" onClick={() => (n ? setOpen(true) : void navigate('/'))}>
            {!n ? 'Open' : onList ? 'Review' : 'Shop for this'}
          </Button>
        </div>
      )}
      {open && <ShopSheet plan={plan} listId={list.id} onDone={() => setOpen(false)} />}
    </Sheet>
  )
}

function ShopSheet({
  plan,
  listId,
  onDone,
}: {
  plan: PlanData
  listId: string
  onDone: () => void
}) {
  const products = useProducts()
  const stats = useProductStats()
  const icons = useIconLookup()
  // Lines flipped from how they start.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set())
  const toggle = (id: string) =>
    setToggled((s) => {
      const next = new Set(s)
      if (!next.delete(id)) next.add(id)
      return next
    })
  const { add, change, remove, check } = plan.diff
  const note = haveNote(plan)
  const ctx: ShopContext = { listId, products, stats }

  const icon = (productId?: string | null, ingredientId?: string) => {
    const p = products.find((x) => x.id === productId)
    return foodIconFor(
      {
        icon: p?.icon,
        ingredientId: p?.ingredientId ?? ingredientId,
        categoryId: p?.categoryId ?? null,
      },
      icons,
    )
  }

  const apply = () => {
    const { apply, undo } = shopCommands(plan, ctx, toggled)
    void dispatch('plan.list.apply', apply)
    onDone()
    toast({
      title: 'List updated',
      tone: 'info',
      duration: 8000,
      ...(undo
        ? {
            action: {
              label: 'Undo',
              onClick: () =>
                void (async () => {
                  for (const id of undo.deletes) {
                    // Ticked meanwhile, here or on the other phone: it stays.
                    const row = await db.shopping_item.get(id)
                    if (row && !row.checkedAt) await dispatch('shopping.item.delete', { id })
                  }
                  await dispatch('plan.list.apply', undo.apply)
                  for (const add of undo.restores)
                    await dispatch('shopping.item.add', { ...add, listId, origin: 'plan' })
                })(),
            },
          }
        : {}),
    })
  }

  return (
    <SheetContent
      title="Shop for the plan"
      footer={
        <Button block size="lg" onClick={apply}>
          {buttonLabel(plan, toggled)}
        </Button>
      }
    >
      {add.length + change.length > 0 && (
        <Group title="Buy">
          {add.map((t) => (
            <Line
              key={t.key}
              on={ticked(toggled, t.key)}
              onClick={() => toggle(t.key)}
              icon={icon(t.productId, t.ingredientId)}
              name={t.name}
              sub={reason(plan, t)}
              amount={planAmount(t.qty, t.unit)}
            />
          ))}
          {change.map(({ item, total }) => {
            const was = planAmount(item.qty, item.unit)
            const now = total.qty ? planAmount(total.qty, total.unit) : was
            return (
              <Line
                key={item.id}
                on={ticked(toggled, item.id)}
                onClick={() => toggle(item.id)}
                icon={icon(item.productId, total.ingredientId)}
                name={total.name}
                sub={[was && was !== now && `was ${was}`, reason(plan, total)]
                  .filter(Boolean)
                  .join(' · ')}
                amount={now}
              />
            )
          })}
        </Group>
      )}
      {remove.length > 0 && (
        <Group title="No longer needed">
          {remove.map((i) => (
            <Line
              key={i.id}
              on={ticked(toggled, i.id)}
              onClick={() => toggle(i.id)}
              icon={icon(i.productId)}
              name={products.find((p) => p.id === i.productId)?.name ?? i.text}
              sub="Take off the List"
            />
          ))}
        </Group>
      )}
      {check.length > 0 && (
        <Group title="Check you have enough">
          {check.map((t) => (
            <Line
              key={t.key}
              on={ticked(toggled, t.key, t.ticked)}
              onClick={() => toggle(t.key)}
              icon={icon(t.productId, t.ingredientId)}
              name={t.name}
              sub={checkText(plan, t)}
            />
          ))}
        </Group>
      )}
      {note && <p className="t-body-sm m-0 text-ink-muted">{note}</p>}
    </SheetContent>
  )
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-1.5">
      <h3 className="t-label m-0 px-0.5 tracking-wide text-ink-muted uppercase">{title}</h3>
      <ul className="m-0 flex list-none flex-col divide-y divide-border overflow-hidden rounded-[14px] bg-surface p-0 shadow-card">
        {children}
      </ul>
    </section>
  )
}

function Line({
  on,
  onClick,
  icon,
  name,
  sub,
  amount,
}: {
  on: boolean
  onClick: () => void
  icon: string
  name: string
  sub: string
  amount?: string
}) {
  return (
    <li>
      {/* biome-ignore lint/a11y/useSemanticElements: the whole row is the checkbox */}
      <button
        type="button"
        role="checkbox"
        aria-checked={on}
        aria-label={name}
        onClick={onClick}
        className="flex w-full items-center gap-3 border-0 bg-transparent px-3 py-2.5 text-left text-ink"
      >
        <span
          className={cn(
            'grid size-[26px] shrink-0 place-items-center rounded-[8px] border-2 border-border text-on-brand',
            on && 'border-brand bg-brand',
          )}
        >
          {on && <Check aria-hidden className="size-4" strokeWidth={3} />}
        </span>
        <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-surface-2">
          <FoodIcon k={icon} size={20} />
        </span>
        <span className={cn('flex min-w-0 flex-1 flex-col', !on && 'opacity-60')}>
          <span className="truncate font-semibold">{name}</span>
          {sub && <span className="text-[12px] font-medium text-ink-muted">{sub}</span>}
        </span>
        {amount && <b className="shrink-0 tabular-nums">{amount}</b>}
      </button>
    </li>
  )
}
