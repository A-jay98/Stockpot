import { format, type Rat, rat } from '../../../lib/units'
import type { LocationKind, StockLevel } from '../../../offline/replica'
import { unitFromWord } from '../../catalog/suggest'

/**
 * Typed and dictated quick add (architecture-m3 §7): free text → items, on the device, so it works
 * offline and as you type. Pure. `internal/capture/text` is the same in Go, for text the public API
 * gets; both run the cases in its `testdata/parse.json`, so a change in one fails the other.
 */

export type ParsedItem = {
  /** The item as typed. */
  raw: string
  /** What's left once amounts, dates and places are read off ('' when nothing is). */
  name: string
  qty?: string
  unit?: string
  /** Packs of that amount: "2 x 500 g" is 2 × 500 g. */
  count?: number
  /** A rough amount ("some", "half a bottle", "almost out"): never forces counting. */
  level?: StockLevel
  expiresOn?: string
  expiryKind?: 'use_by' | 'best_before'
  /** A date was written but can't be read for sure ("05/06/27"): the user picks it. */
  unsureDate?: string
  location?: Exclude<LocationKind, 'other'>
}

/** Items that contain "and" but are one thing. Ingredient names and aliases add to these. */
export const KNOWN_PAIRS = [
  'salt and pepper',
  'mac and cheese',
  'half and half',
  'sweet and sour sauce',
  'oil and vinegar',
  'fish and chips',
  'pork and beans',
  'peanut butter and jelly',
  'shampoo and conditioner',
  'bread and butter pickles',
]

const PROTECT = '\u0001'

/**
 * Splits a list into items: new lines, semicolons, commas (not in "1,5"), sentence ends and " and "
 * between items ("salt and pepper" stays one item).
 */
export function splitItems(text: string, pairs: Iterable<string> = KNOWN_PAIRS): string[] {
  const known = [...new Set([...pairs].map((p) => p.trim().toLowerCase()))].filter((p) =>
    / (?:and|&) /.test(p),
  )
  let t = text.replace(/\r/g, '')
  for (const p of known) {
    const re = new RegExp(`(^|[^\\p{L}])(${escapeRe(p)})(?=$|[^\\p{L}])`, 'giu')
    t = t.replace(
      re,
      (_, pre: string, m: string) => pre + m.replace(/ (and|&) /gi, `${PROTECT}$1${PROTECT}`),
    )
  }
  return t
    .split(/\n|;|(?<!\d),|,(?!\d)|\.\s+(?=\p{L})|\s+(?:and|&|plus)\s+/iu)
    .map((s) =>
      s
        .replaceAll(PROTECT, ' ')
        .replace(/^\s*(?:and|&|plus|also)\s+/i, '')
        .replace(/[\s.!?…]+$/u, '')
        .trim(),
    )
    .filter(Boolean)
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// ---------------------------------------------------------------------------------------------
// Numbers

const WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  fifteen: 15,
  twenty: 20,
  couple: 2,
}
const FRACTIONS: Record<string, string> = { '½': '1/2', '¼': '1/4', '¾': '3/4', '⅓': '1/3' }

/** A number as typed: "2", "1.5", "1,5", "1/2", "1 1/2", "½", "two". */
const NUM = String.raw`(?:\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:[.,]\d+)?|[½¼¾⅓]|${Object.keys(WORDS).join('|')})`

function num(s: string): Rat | null {
  let t = s.trim().toLowerCase()
  for (const [k, v] of Object.entries(FRACTIONS)) t = t.replace(k, v)
  const w = WORDS[t]
  if (w) return { n: BigInt(w), d: 1n }
  const mixed = /^(\d+)\s+(\d+)\/(\d+)$/.exec(t)
  if (mixed) {
    const d = BigInt(mixed[3] as string)
    if (d === 0n) return null
    return { n: BigInt(mixed[1] as string) * d + BigInt(mixed[2] as string), d }
  }
  const frac = /^(\d+)\/(\d+)$/.exec(t)
  if (frac) {
    const d = BigInt(frac[2] as string)
    return d === 0n ? null : { n: BigInt(frac[1] as string), d }
  }
  return rat(t.replace(',', '.'))
}

const qtyOf = (s: string): string | undefined => {
  const r = num(s)
  if (!r || r.n <= 0n) return undefined
  return format(r)
}

/** The unit code for a word ("litres" → l), or undefined. */
const unit = (w: string | undefined) => (w ? unitFromWord(w) : undefined)

// ---------------------------------------------------------------------------------------------
// Dates

const MONTHS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
] as const
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?`
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const WEEKDAY = `(?:sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?)`
const ORD = `(?:st|nd|rd|th)?`
const SPAN = String.raw`(?:${NUM}|an?)\s*(?:days?|weeks?|wks?|months?)`

/** Anything a date can be, after "use by" and friends. */
const DATE = [
  `today|tonight|tomorrow|tmrw?`,
  String.raw`(?:(?:this|next|on)\s+)?${WEEKDAY}`,
  String.raw`${MONTH}\s*\d{1,2}${ORD}(?:,?\s*\d{4})?`,
  String.raw`\d{1,2}${ORD}\s*(?:of\s+)?${MONTH}(?:,?\s*\d{4})?`,
  String.raw`\d{4}-\d{1,2}-\d{1,2}`,
  String.raw`\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?`,
  String.raw`(?:in|within)\s+${SPAN}`,
  String.raw`next\s+(?:week|month)`,
].join('|')

const PREFIX = String.raw`use\s+by|use\s+before|best\s+before|best\s+by|bb|exp(?:ires|iry|iring|\.)?(?:\s+on)?|expiring|good\s+(?:until|till|til|thru|through)|until|till`

/** "use by friday", "exp 12/05", "best before dec 3", "use within 3 days". */
const PREFIXED = new RegExp(String.raw`(?:^|\s)(${PREFIX}|use)[:\s]+(${DATE})(?=$|[\s,.;])`, 'iu')
/** "good for a week", "keeps 5 days", "in 3 days". */
const RELATIVE = new RegExp(
  String.raw`(?:^|\s)(?:(?:good|keeps|lasts|fine)\s+(?:for\s+)?|(?:in|within)\s+)(${SPAN})(?=$|[\s,.;])`,
  'iu',
)

type Day = { y: number; m: number; d: number }

const fromISO = (s: string): Day => {
  const [y, m, d] = s.split('-').map(Number) as [number, number, number]
  return { y, m, d }
}
const toISO = ({ y, m, d }: Day) =>
  `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
const utc = (x: Day) => Date.UTC(x.y, x.m - 1, x.d)
const addDays = (s: string, n: number) => {
  const t = new Date(utc(fromISO(s)) + n * 86_400_000)
  return toISO({ y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() })
}
const addMonths = (s: string, n: number) => {
  const x = fromISO(s)
  const t = new Date(Date.UTC(x.y, x.m - 1 + n, 1))
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate()
  return toISO({ y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: Math.min(x.d, last) })
}
const valid = (x: Day) => {
  if (x.m < 1 || x.m > 12 || x.d < 1) return false
  return x.d <= new Date(Date.UTC(x.y, x.m, 0)).getUTCDate()
}
const monthOf = (w: string) => MONTHS.indexOf(w.slice(0, 3).toLowerCase() as never) + 1

/** The next date with this month and day on or after today. */
function nextOccurrence(m: number, d: number, today: string): string | null {
  const t = fromISO(today)
  for (const y of [t.y, t.y + 1, t.y + 2, t.y + 3, t.y + 4]) {
    const x = { y, m, d }
    if (valid(x) && toISO(x) >= today) return toISO(x)
  }
  return null
}

const year = (s: string) => {
  const n = Number(s)
  return s.length <= 2 ? 2000 + n : n
}

function spanDays(s: string, today: string): string | null {
  const m = new RegExp(String.raw`^(${NUM}|an?)\s*(day|week|wk|month)s?$`, 'iu').exec(s.trim())
  if (!m) return null
  const n = /^an?$/i.test(m[1] as string) ? 1 : Number(qtyOf(m[1] as string) ?? 'NaN')
  if (!Number.isFinite(n) || n <= 0 || n > 400) return null
  const per = (m[2] as string).toLowerCase()
  if (per === 'month')
    return Number.isInteger(n) ? addMonths(today, n) : addDays(today, Math.round(n * 30))
  return addDays(today, Math.round(per === 'day' ? n : n * 7))
}

/**
 * A date phrase → ISO date. Numeric dates are day/month or month/day (Canada uses both): the
 * reading that is in the future and within 2 years wins; with no year, the nearer of the two. When
 * both (or neither) fit, it's unsure.
 */
export function readDate(
  phrase: string,
  today: string,
): { on: string } | { unsure: string } | null {
  const p = phrase.trim().toLowerCase().replace(/\s+/g, ' ')
  if (p === 'today' || p === 'tonight') return { on: today }
  if (/^tmrw?$|^tomorrow$/.test(p)) return { on: addDays(today, 1) }
  if (p === 'next week') return { on: addDays(today, 7) }
  if (p === 'next month') return { on: addMonths(today, 1) }
  let m = new RegExp(`^(?:(this|next|on) )?(${WEEKDAY})$`, 'u').exec(p)
  if (m) {
    const want = DAYS.indexOf((m[2] as string).slice(0, 3) as never)
    const now = new Date(utc(fromISO(today))).getUTCDay()
    let ahead = (want - now + 7) % 7
    if (m[1] === 'next' && ahead === 0) ahead = 7
    return { on: addDays(today, ahead) }
  }
  m = new RegExp(`^(?:in |within )?(${SPAN})$`, 'u').exec(p)
  if (m) {
    const on = spanDays(m[1] as string, today)
    return on ? { on } : null
  }
  m = new RegExp(String.raw`^(${MONTH}) ?(\d{1,2})${ORD}(?:,? ?(\d{4}))?$`, 'u').exec(p)
  const named = m
    ? { m: monthOf(m[1] as string), d: Number(m[2]), y: m[3] }
    : (() => {
        const x = new RegExp(
          String.raw`^(\d{1,2})${ORD} ?(?:of )?(${MONTH})(?:,? ?(\d{4}))?$`,
          'u',
        ).exec(p)
        return x ? { m: monthOf(x[2] as string), d: Number(x[1]), y: x[3] } : null
      })()
  if (named) {
    if (named.y) {
      const x = { y: Number(named.y), m: named.m, d: named.d }
      return valid(x) ? { on: toISO(x) } : { unsure: phrase.trim() }
    }
    const on = nextOccurrence(named.m, named.d, today)
    return on ? { on } : { unsure: phrase.trim() }
  }
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(p)
  if (m) {
    const x = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) }
    return valid(x) ? { on: toISO(x) } : { unsure: phrase.trim() }
  }
  m = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2}|\d{4}))?$/.exec(p)
  if (m) {
    const a = Number(m[1])
    const b = Number(m[2])
    const readings = [
      { d: a, m: b },
      { d: b, m: a },
    ]
    let found: string[]
    if (m[3]) {
      const y = year(m[3])
      const limit = addDays(today, 731)
      found = readings
        .map((r) => ({ y, ...r }))
        .filter(valid)
        .map(toISO)
        .filter((s) => s >= today && s <= limit)
    } else {
      found = readings.flatMap((r) => nextOccurrence(r.m, r.d, today) ?? []).sort()
      found = found.slice(0, 1)
    }
    found = [...new Set(found)]
    return found.length === 1 ? { on: found[0] as string } : { unsure: phrase.trim() }
  }
  return null
}

// ---------------------------------------------------------------------------------------------
// Items

const LEVEL_WORDS: [RegExp, StockLevel][] = [
  [/^(?:almost|nearly) (?:out of|empty|gone)\s+(?:of\s+)?/i, 'almost_out'],
  [/^(?:running )?low (?:on|of)\s+/i, 'low'],
  [/^(?:a (?:little|bit)(?: bit)?(?: of)?)\s+/i, 'low'],
  [/^most of (?:a |an |the )?/i, 'most'],
  [/^(?:some|a few|a bit of|a little bit of|a full)\s+/i, 'full'],
]
const LEVEL_TAILS: [RegExp, StockLevel][] = [
  [/\s+(?:is |are )?(?:almost|nearly) (?:out|empty|gone)$/i, 'almost_out'],
  [/\s+(?:is |are )?(?:running )?low$/i, 'low'],
  [/\s+(?:is |are )?half (?:full|empty|left)$/i, 'half'],
]

const LOCATIONS: Record<string, ParsedItem['location']> = {
  fridge: 'fridge',
  refrigerator: 'fridge',
  freezer: 'freezer',
  pantry: 'pantry',
  cupboard: 'pantry',
  cabinet: 'pantry',
}
const LOC = Object.keys(LOCATIONS).join('|')

const tidy = (s: string) =>
  s
    .replace(/\s+/g, ' ')
    .replace(/^[\s,:;-]+|[\s,:;-]+$/g, '')
    .replace(/^(?:the|of)\s+/i, '')
    .trim()

/** Reads amount, rough level, expiry and place off one item. `today` is YYYY-MM-DD. */
export function parseItem(raw: string, today: string): ParsedItem {
  const out: ParsedItem = { raw: raw.trim(), name: '' }
  let s = ` ${out.raw} `

  // Expiry: "use by friday", "exp 12/05", then "good for a week".
  const pre = PREFIXED.exec(s)
  const rel = pre ? null : RELATIVE.exec(s)
  let m = pre
  if (m) {
    const r = readDate(m[2] as string, today)
    if (r) {
      out.expiryKind = /^b/i.test(m[1] as string) ? 'best_before' : 'use_by'
      if ('on' in r) out.expiresOn = r.on
      else out.unsureDate = r.unsure
      s = `${s.slice(0, m.index)} ${s.slice(m.index + m[0].length)}`
    }
  } else if (rel) {
    const on = spanDays(rel[1] as string, today)
    if (on) {
      out.expiresOn = on
      out.expiryKind = 'use_by'
      s = `${s.slice(0, rel.index)} ${s.slice(rel.index + rel[0].length)}`
    }
  }

  // Place: "in the freezer", "for the pantry", a trailing "fridge".
  m = new RegExp(String.raw`\s(?:goes in|in|into|for|to)\s+(?:the\s+)?(${LOC})(?=\s)`, 'i').exec(s)
  m ??= new RegExp(String.raw`\s(${LOC})\s*$`, 'i').exec(s)
  if (m && s.slice(0, m.index).trim()) {
    out.location = LOCATIONS[(m[1] as string).toLowerCase()]
    s = `${s.slice(0, m.index)} ${s.slice(m.index + m[0].length)}`
  }
  s = tidy(s)

  // Rough levels: "some onions", "almost out of rice", "rice almost out".
  for (const [re, level] of LEVEL_WORDS) {
    const x = re.exec(s)
    if (x) {
      out.level = level
      s = tidy(s.slice(x[0].length))
      break
    }
  }
  if (!out.level) {
    for (const [re, level] of LEVEL_TAILS) {
      const x = re.exec(s)
      if (x) {
        out.level = level
        s = tidy(s.slice(0, x.index))
        break
      }
    }
  }

  // "half a bottle of olive oil" is a level; "half a kg of rice" is 0.5 kg.
  const half = out.level ? null : /^half\s+(?:an?\s+)?([\p{L}]+)\s+(?:of\s+)?/iu.exec(s)
  if (half) {
    m = half
    const u = unit(m[1])
    if (u && ['kg', 'l', 'lb', 'cup'].includes(u)) {
      out.qty = '0.5'
      out.unit = u
      s = tidy(s.slice(m[0].length))
    } else if (u) {
      out.level = 'half'
      s = tidy(s.slice(m[0].length))
    }
  }

  if (!out.level && out.qty === undefined) s = readAmount(s, out)

  // "frozen dumplings": dumplings, in the freezer (the resolver's rule).
  m = /^frozen\s+(?=\S)/i.exec(s)
  if (m) {
    out.location ??= 'freezer'
    s = tidy(s.slice(m[0].length))
  }
  s = tidy(s.replace(/^(?:an?|some)\s+/i, ''))
  out.name = s ? s.charAt(0).toUpperCase() + s.slice(1) : ''
  return out
}

type AmountRule = {
  re: RegExp
  /** Fills `out` and says which end the amount was at, or null when it isn't one after all. */
  read: (m: RegExpExecArray, out: ParsedItem) => 'start' | 'end' | null
}

const AMOUNT_RULES: AmountRule[] = [
  {
    re: /^half\s+(?:a\s+)?dozen\b(?:\s+of)?/i,
    read: (_, out) => {
      out.qty = '6'
      out.unit = 'ea'
      return 'start'
    },
  },
  {
    re: new RegExp(String.raw`^(?:(${NUM}|an?)\s+)?dozens?\b(?:\s+of)?`, 'iu'),
    read: (m, out) => {
      const n = m[1] && !/^an?$/i.test(m[1]) ? Number(qtyOf(m[1])) : 1
      out.qty = String(12 * (Number.isFinite(n) && n > 0 ? n : 1))
      out.unit = 'ea'
      return 'start'
    },
  },
  // 2 x 500 g
  {
    re: new RegExp(String.raw`^(\d+)\s*[x×]\s*(${NUM})\s*([\p{L}]+)\b(?:\s+of\b)?`, 'iu'),
    read: (m, out) => {
      const count = Number(m[1])
      const q = qtyOf(m[2] as string)
      const u = unit(m[3])
      if (!q || !u || count < 1 || count > 100) return null
      if (count > 1) out.count = count
      out.qty = q
      out.unit = u
      return 'start'
    },
  },
  // 2L, 500 g, 2 cans of, two bags of
  {
    re: new RegExp(String.raw`^(${NUM})\s*([\p{L}]+)\.?(?=\s|$)(?:\s+of\b)?`, 'iu'),
    read: (m, out) => {
      const q = qtyOf(m[1] as string)
      const u = unit(m[2])
      if (!q || !u) return null
      out.qty = q
      out.unit = u
      return 'start'
    },
  },
  // a bag of, one jar of, bag of
  {
    re: /^(?:(?:an?|one)\s+)?([\p{L}]+)\s+of\s+(?=\S)/iu,
    read: (m, out) => {
      const u = unit(m[1])
      if (!u) return null
      out.qty = '1'
      out.unit = u
      return 'start'
    },
  },
  // x6, 6x
  {
    re: /^(?:x\s*(\d+)|(\d+)\s*x)\s+/i,
    read: (m, out) => {
      out.qty = m[1] ?? m[2]
      return 'start'
    },
  },
  // 3 apples, two onions, a couple of limes
  {
    re: new RegExp(String.raw`^(?:a\s+)?(${NUM})\s+(?:of\s+)?(?=\p{L})`, 'iu'),
    read: (m, out) => {
      const q = qtyOf(m[1] as string)
      if (!q) return null
      out.qty = q
      return 'start'
    },
  },
  // milk 2l, eggs x12, limes 4
  {
    re: new RegExp(String.raw`\s(?:x\s*(\d+)|(\d+)\s*x|(${NUM})\s*([\p{L}]+)?)$`, 'iu'),
    read: (m, out) => {
      const q = qtyOf((m[1] ?? m[2] ?? m[3]) as string)
      const u = m[4] ? unit(m[4]) : undefined
      if (!q || (m[4] && !u)) return null
      out.qty = q
      if (u) out.unit = u
      return 'end'
    },
  },
]

/** Leading or trailing amount: "2L", "1 kg", "2 cans of", "a bag of", "dozen", "x6", "milk 2l". */
function readAmount(s: string, out: ParsedItem): string {
  for (const rule of AMOUNT_RULES) {
    const m = rule.re.exec(s)
    if (!m) continue
    const at = rule.read(m, out)
    if (at === 'start') return tidy(s.slice(m[0].length))
    if (at === 'end') return tidy(s.slice(0, m.index))
  }
  return s
}

/** The whole text → items. */
export function parseText(
  text: string,
  today: string,
  pairs: Iterable<string> = KNOWN_PAIRS,
): ParsedItem[] {
  return splitItems(text, pairs).map((seg) => parseItem(seg, today))
}
