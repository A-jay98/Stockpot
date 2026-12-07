import { Sparkles } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { v4 as uuidv4, v5 as uuidv5, v7 as uuidv7 } from 'uuid'
import { ApiError } from '../../../api/problem'
import { dispatch } from '../../../offline/outbox'
import { useOnline } from '../../../pwa/useOnline'
import { Button, Textarea, toast } from '../../../ui'
import { useCategories, useIngredients, useLocations, useProducts } from '../../catalog/hooks'
import { foodIconFor, useIconLookup } from '../../catalog/icons'
import { useSuggestIndex } from '../../catalog/useSuggest'
import { today } from '../../inventory/dates'
import { usePlaceContext } from '../../inventory/place'
import { commitPlan } from '../plan'
import { LineRow } from '../review/CaptureReview'
import { guessLines, useVoiceAvailable } from '../text/api'
import {
  applyGuesses,
  type CaptureLineInput,
  draftLine,
  guessKey,
  matchItems,
  previewLine,
  type TextGuess,
  unmatched,
} from '../text/match'
import { KNOWN_PAIRS, parseText } from '../text/parse'
import { VoiceButton } from '../text/VoiceButton'
import '../commands'

const PLACEHOLDER = '2L milk, dozen eggs, 1kg chicken thighs use by friday, cilantro'
/** Wait for a pause in typing before asking the server about new names. */
const ASK_AFTER_MS = 900

/** "null": asked, and the server had nothing (or couldn't answer); the line stays as typed. */
type Guesses = Map<string, TextGuess | null>

/**
 * Quick add → Type (architecture-m3 §7): type or dictate what you got; the list is read on the
 * phone as you type (offline too), matched to your products and ingredients, and names nothing
 * matched go to the server (rules, then AI) once you pause. "Add N items" saves it as a capture
 * and commits it; tapping a line saves it unadded and opens the review to fix it.
 */
export function TypeTab() {
  const navigate = useNavigate()
  const online = useOnline()
  const voice = useVoiceAvailable()
  const [text, setText] = useState('')
  const [dictated, setDictated] = useState(false)
  const [focused, setFocused] = useState(false)
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set())
  const [guesses, setGuesses] = useState<Guesses>(() => new Map())
  const [asking, setAsking] = useState(0)
  // Line ids are stable for a given item while you type; a new list after "Add" gets new ones.
  const [session, setSession] = useState(() => uuidv4())
  const busy = useRef(false)

  const index = useSuggestIndex()
  const ingredients = useIngredients()
  const locations = useLocations()
  const categories = useCategories()
  const products = useProducts()
  const icons = useIconLookup()
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])

  const pairs = useMemo(
    () => [
      ...KNOWN_PAIRS,
      ...ingredients.flatMap((i) =>
        [i.name, i.plural ?? '', ...i.aliases].filter((n) => / and /i.test(n)),
      ),
    ],
    [ingredients],
  )
  const items = useMemo(() => parseText(text, today(), pairs), [text, pairs])
  const matched = useMemo(() => matchItems(items, index), [items, index])
  const drafts = useMemo(
    () => applyGuesses(matched, (k) => guesses.get(k) ?? undefined),
    [matched, guesses],
  )

  // Ask the server about names nothing matched, once typing pauses. The item still being typed
  // waits until it's finished (a separator after it, or the box loses focus).
  const finished = /[\n,;.]\s*$/.test(text) || !focused
  const toAsk = useMemo(() => {
    const done = finished ? matched : matched.slice(0, -1)
    return unmatched(done).filter((n) => !guesses.has(guessKey(n)))
  }, [matched, finished, guesses])
  const askKey = toAsk.join('\n')
  useEffect(() => {
    if (!online || !askKey) return
    const names = askKey.split('\n').slice(0, 30)
    const ctl = new AbortController()
    const timer = setTimeout(() => {
      setAsking((n) => n + 1)
      guessLines(names, ctl.signal)
        .then((got) => {
          setGuesses((prev) => {
            const next = new Map(prev)
            for (const n of names) next.set(guessKey(n), null)
            for (const g of got) {
              const n = names[g.index]
              if (n) next.set(guessKey(n), g)
            }
            return next
          })
        })
        .catch((e: unknown) => {
          if (ctl.signal.aborted) return
          // The server answered that it can't place them (AI unavailable, bad request): keep them
          // as typed and don't ask again. A network or server error leaves them to the next pause.
          if (!(e instanceof ApiError) || (e.status >= 500 && e.status !== 503)) return
          setGuesses((prev) => {
            const next = new Map(prev)
            for (const n of names) next.set(guessKey(n), null)
            return next
          })
        })
        .finally(() => setAsking((n) => n - 1))
    }, ASK_AFTER_MS)
    return () => {
      clearTimeout(timer)
      ctl.abort()
    }
  }, [askKey, online])

  const keyOf = (i: number) => `${i}|${items[i]?.raw.toLowerCase()}`
  const inputs: CaptureLineInput[] = useMemo(
    () =>
      drafts.map((d, i) => {
        const line = draftLine(uuidv5(`${i}|${d.item.raw.toLowerCase()}`, session), d, locations)
        return skipped.has(`${i}|${d.item.raw.toLowerCase()}`)
          ? { ...line, state: 'skipped' }
          : line
      }),
    [drafts, locations, session, skipped],
  )
  const preview = useMemo(() => inputs.map((l, i) => previewLine('', i + 1, l)), [inputs])
  const places = usePlaceContext()
  const plan = useMemo(
    () =>
      commitPlan(preview, {
        products: byId,
        locations,
        categories: new Map(categories.map((c) => [c.id, c])),
        ingredientCategories: new Map(ingredients.map((i) => [i.id, i.categoryId])),
        places,
      }),
    [preview, byId, locations, categories, ingredients, places],
  )
  const entries = useMemo(() => new Map(plan.entries.map((e) => [e.line.id, e])), [plan])

  const storeId = useMemo(() => {
    const ids = new Set(drafts.flatMap((d) => (d.storeId ? [d.storeId] : [])))
    return ids.size === 1 ? [...ids][0] : undefined
  }, [drafts])

  /** Saves the list as a capture (lines as shown); returns its id. */
  const save = async () => {
    const id = uuidv7()
    await dispatch('capture.create', {
      id,
      kind: dictated ? 'voice' : 'text',
      inputText: text.slice(0, 4000),
      ...(storeId ? { storeId } : {}),
      lines: inputs,
    })
    return id
  }
  const reset = () => {
    setText('')
    setDictated(false)
    setSkipped(new Set())
    setSession(uuidv4())
  }

  const add = async () => {
    if (busy.current || plan.count === 0) return
    busy.current = true
    try {
      const n = plan.count
      const id = await save()
      await dispatch('capture.commit', {
        id,
        lines: plan.entries.map((e) => e.line.id),
        tickList: true,
      })
      reset()
      toast({
        title: `Added ${n} ${n === 1 ? 'item' : 'items'}`,
        tone: 'success',
        action: { label: 'Undo', onClick: () => void dispatch('capture.undo', { id }) },
      })
      navigate(`/add/captures/${id}`)
    } finally {
      busy.current = false
    }
  }

  const fix = async (lineId: string) => {
    if (busy.current) return
    busy.current = true
    try {
      const id = await save()
      reset()
      navigate(`/add/captures/${id}?line=${lineId}`)
    } finally {
      busy.current = false
    }
  }

  const shown = preview.filter((l) => l.raw)
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="quick-add-text" className="text-[13px] font-semibold text-ink-muted">
          What did you get?
        </label>
        <Textarea
          id="quick-add-text"
          rows={3}
          value={text}
          placeholder={PLACEHOLDER}
          onChange={(e) => setText(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          enterKeyHint="enter"
          autoCapitalize="sentences"
        />
        {voice ? (
          <VoiceButton
            onText={(said) => {
              setText((t) => (t.trim() ? `${t.replace(/[\s,]+$/, '')}, ${said}` : said))
              setDictated(true)
            }}
          />
        ) : (
          <span className="text-[13px] text-ink-muted">
            {online
              ? 'Separate items with commas or new lines. Your keyboard’s mic works too.'
              : 'Offline: items are matched on this phone; new ones are added as typed.'}
          </span>
        )}
      </div>

      {shown.length > 0 && (
        <>
          <div className="mx-0.5 -mb-2 flex items-baseline justify-between gap-2">
            <h2 className="m-0 text-[17px] font-semibold">
              We understood {shown.length} {shown.length === 1 ? 'item' : 'items'}
            </h2>
            <span className="flex items-center gap-1 text-[12px] text-ink-muted" role="status">
              {asking > 0 ? (
                <>
                  <Sparkles className="size-3.5" aria-hidden />
                  Checking new names…
                </>
              ) : (
                'Tap to fix'
              )}
            </span>
          </div>
          <ul className="m-0 list-none rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
            {preview.map((l, i) => {
              const product = l.productId ? byId.get(l.productId) : undefined
              const entry = entries.get(l.id)
              const k = keyOf(i)
              return (
                <LineRow
                  key={l.id}
                  line={l}
                  entry={entry}
                  product={product}
                  productName={product?.name ?? entry?.name}
                  icon={foodIconFor(product ?? { ingredientId: l.ingredientId }, icons)}
                  locations={locations}
                  committed={false}
                  onOpen={() => void fix(l.id)}
                  onToggle={() =>
                    setSkipped((prev) => {
                      const next = new Set(prev)
                      if (next.has(k)) next.delete(k)
                      else next.add(k)
                      return next
                    })
                  }
                />
              )
            })}
          </ul>
          <div className="sticky bottom-[calc(76px+env(safe-area-inset-bottom))] z-20 -mx-4 border-t border-border bg-bg px-4 py-3 md:bottom-0 md:-mx-8 md:flex md:justify-end md:px-8">
            <Button
              block
              className="md:w-auto"
              disabled={plan.count === 0}
              onClick={() => void add()}
            >
              Add {plan.count} {plan.count === 1 ? 'item' : 'items'}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
