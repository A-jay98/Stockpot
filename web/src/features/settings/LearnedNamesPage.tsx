import { useLiveQuery } from 'dexie-react-hooks'
import { Check, Trash2, Unlink } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Page } from '../../app/Page'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import type { Ingredient, Product } from '../../offline/replica'
import { Button, List, ListItem, Sheet, SheetContent } from '../../ui'
import { FoodIcon } from '../../ui/food-icons'
import { useIngredients, useProducts } from '../catalog/hooks'
import { foodIconFor, useIconLookup } from '../catalog/icons'
import { matchState } from '../catalog/match'
import { normalize } from '../catalog/suggest/text'
import { rankIngredients } from '../recipes/IngredientPicker'
import { SearchField } from '../recipes/SearchField'

const label = (p: Pick<Product, 'name' | 'brand'>) => (p.brand ? `${p.name} · ${p.brand}` : p.name)

/** A name is "learned" when it isn't simply the ingredient's own name ("برنج" → Rice, "sal" → Butter). */
export const isLearned = (p: Product, ing: Ingredient | undefined) =>
  !ing || ![ing.name, ing.plural].some((n) => n && normalize(n) === normalize(p.name))

/** Product ids still in stock or on the shopping list (unchecked): those can't be forgotten. */
function useInUse(): Set<string> {
  return useLiveQuery(
    async () => {
      const [stock, items] = await Promise.all([
        db.stock_item.toArray(),
        db.shopping_item.toArray(),
      ])
      return new Set([
        ...stock.map((s) => s.productId),
        ...items.flatMap((i) => (i.productId && !i.checkedAt ? [i.productId] : [])),
      ])
    },
    [],
    new Set<string>(),
  )
}

/** Every name the household has used, what Stockpot reads it as, and a way to fix or forget it. */
export function LearnedNamesPage() {
  const products = useProducts()
  const ingredients = useIngredients()
  const lookup = useIconLookup()
  const inUse = useInUse()
  const [q, setQ] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const byId = useMemo(() => new Map(ingredients.map((i) => [i.id, i])), [ingredients])

  const rows = useMemo(() => {
    const t = normalize(q.trim())
    return products
      .map((p) => ({ p, m: matchState(p, byId) }))
      .filter(({ p, m }) => {
        if (!t) return true
        const ing = m.kind === 'unmatched' ? undefined : m.ingredient
        return [p.name, p.brand ?? '', ing?.name ?? ''].some((s) => normalize(s).includes(t))
      })
  }, [products, byId, q])
  const learned = rows.filter(({ p }) => isLearned(p, byId.get(p.ingredientId ?? '')))
  const plain = rows.filter(({ p }) => !isLearned(p, byId.get(p.ingredientId ?? '')))
  const current = products.find((p) => p.id === editing)

  const section = (title: string, list: typeof rows) =>
    list.length > 0 && (
      <section aria-label={title} className="flex flex-col gap-2">
        <h2 className="t-label m-0 text-ink-muted">{title}</h2>
        <List>
          {list.map(({ p, m }) => (
            <ListItem
              key={p.id}
              asChild
              leading={<FoodIcon k={foodIconFor(p, lookup)} />}
              title={label(p)}
              subtitle={
                m.kind === 'unmatched'
                  ? 'Not matched'
                  : m.kind === 'matched'
                    ? `Means ${m.ingredient.name}`
                    : `Maybe ${m.ingredient?.name ?? '…'}`
              }
            >
              <button
                type="button"
                className="border-0 bg-transparent"
                aria-label={`Edit ${label(p)}`}
                onClick={() => setEditing(p.id)}
              />
            </ListItem>
          ))}
        </List>
      </section>
    )

  return (
    <Page title="Learned names">
      <p className="t-body-sm m-0 text-ink-muted">
        Names you’ve typed and the ingredient Stockpot reads them as. Tap one to change what it
        means, unlink it, or forget it.
      </p>
      <SearchField
        aria-label="Search names"
        placeholder="Search names"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      {rows.length === 0 && (
        <p className="t-body-sm m-0 text-ink-muted">
          {q.trim() ? `No names match “${q.trim()}”.` : 'No names yet.'}
        </p>
      )}
      {section('Your own names', learned)}
      {section('Same as the ingredient', plain)}
      <Sheet open={current !== undefined} onOpenChange={(o) => !o && setEditing(null)}>
        {current ? (
          <NameSheet
            key={current.id}
            product={current}
            ingredient={byId.get(current.ingredientId ?? '')}
            ingredients={ingredients}
            inUse={inUse.has(current.id)}
            onDone={() => setEditing(null)}
          />
        ) : null}
      </Sheet>
    </Page>
  )
}

function NameSheet({
  product,
  ingredient,
  ingredients,
  inUse,
  onDone,
}: {
  product: Product
  ingredient: Ingredient | undefined
  ingredients: Ingredient[]
  inUse: boolean
  onDone: () => void
}) {
  const lookup = useIconLookup()
  const [query, setQuery] = useState(ingredient?.name ?? product.name)
  const results = useMemo(() => rankIngredients(ingredients, query), [ingredients, query])
  const setIngredient = async (id: string | null) => {
    await dispatch('catalog.product.set_ingredient', {
      id: product.id,
      ingredientId: id,
      extraIngredientIds: id === product.ingredientId ? product.extraIngredientIds : [],
    })
    onDone()
  }
  const forget = async () => {
    await dispatch('catalog.product.delete', { id: product.id })
    onDone()
  }
  return (
    <SheetContent
      title={label(product)}
      description={
        ingredient ? `Stockpot reads this as ${ingredient.name}.` : 'Not matched to an ingredient.'
      }
    >
      <SearchField
        aria-label="Search ingredients"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {results.length === 0 ? (
        <p className="t-body-sm m-0 px-1 text-ink-muted">No ingredient matches “{query}”.</p>
      ) : (
        <List aria-label="Ingredients">
          {results.map((ing) => {
            const isCurrent = ing.id === product.ingredientId
            return (
              <ListItem
                key={ing.id}
                asChild
                leading={<FoodIcon k={foodIconFor({ ingredientId: ing.id }, lookup)} />}
                title={ing.name}
                subtitle={isCurrent ? 'Current match' : undefined}
                trailing={isCurrent ? <Check className="size-5 text-brand" aria-hidden /> : null}
              >
                <button
                  type="button"
                  className="border-0 bg-transparent"
                  onClick={() => void setIngredient(ing.id)}
                />
              </ListItem>
            )
          })}
        </List>
      )}
      {product.ingredientId ? (
        <Button variant="ghost" onClick={() => void setIngredient(null)}>
          <Unlink aria-hidden />
          Not an ingredient
        </Button>
      ) : null}
      <Button variant="ghost" disabled={inUse} onClick={() => void forget()}>
        <Trash2 aria-hidden />
        Forget this name
      </Button>
      {inUse && (
        <p className="t-body-sm m-0 text-ink-muted">
          It’s in your kitchen or on your shopping list, so it can’t be forgotten yet. You can still
          change what it means.
        </p>
      )}
    </SheetContent>
  )
}
