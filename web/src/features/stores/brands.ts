import { normalize } from '../catalog/suggest/text'
import { brandMarks } from './marks.gen'

// Full brand logos (wordmarks) by file name, drawn on a white chip. See THIRD_PARTY.md.
const logoFiles = import.meta.glob<string>('./logos/*.svg', {
  eager: true,
  query: '?url',
  import: 'default',
})
const logoUrl = (slug: string) => logoFiles[`./logos/${slug}.svg`]

/**
 * Width ÷ height of each logo. The SVGs' viewBoxes are cropped to the ink, so this is the logo's
 * visible shape (brands.test.ts checks it against the files).
 */
export const logoAspects: Record<string, number> = {
  costco: 3.614,
  kroger: 1.213,
  metro: 4.544,
  publix: 4.432,
  safeway: 5.45,
  sainsburys: 5.297,
  saveon: 4.538,
  sobeys: 4.006,
  tnt: 6.486,
  traderjoes: 9.206,
  walmart: 5.26,
  wholefoods: 1.462,
}

/** Logos that look bigger than their box suggests (solid, heavy letters), and by how much to shrink. */
export const logoOptical: Record<string, number> = { walmart: 0.88 }

/**
 * The size to draw a logo so wordmarks of different shapes look equally big: `height` is the height
 * of a 4:1 wordmark; wider ones get shorter and narrow ones taller (up to `max`), roughly keeping
 * their area. `optical` shrinks a logo that is denser ink than most (a bold one-line wordmark).
 */
export function logoBox(aspect: number, height: number, max = height * 1.4, optical = 1) {
  const h = Math.min(max, height * optical * (4 / aspect) ** 0.55)
  return { height: Math.round(h * 10) / 10, width: Math.round(h * aspect * 10) / 10 }
}

/** How a store is drawn: its brand colours, and a logo glyph or a short monogram. */
export type StoreLook = {
  bg: string
  fg: string
  /** simple-icons path (24×24), drawn in `fg` on `bg`. */
  path?: string
  /** One to three letters when there is no glyph. */
  mono: string
  /** The well-known brand it matched, if any. */
  brand?: string
  /** URL of the brand's full logo, shown instead of the store name. */
  logo?: string
  /** Width ÷ height of `logo`. */
  logoAspect?: number
  /** Optical size correction for `logo` (see logoBox). */
  logoOptical?: number
  /** The store name without the brand ("Burnaby" for "Costco Burnaby"), shown beside the logo. */
  rest?: string
}

type Brand = {
  brand: string
  /** Normalized names (and common short forms) the store can be called. */
  names: string[]
  /** Names too common to match inside a longer name ("Penny's Bakery"): whole name only. */
  whole?: string[]
  bg: string
  fg?: string
  mark?: string
  mono?: string
  /** File name in ./logos of the full logo. */
  logo?: string
}

// Brand colours are approximate; well-known grocers in North America, the UK and Europe. A store
// matches when its normalized name contains one of `names` as whole words ("Costco Burnaby").
const brands: Brand[] = [
  {
    brand: 'Costco',
    names: ['costco', 'costco wholesale'],
    bg: '#E31837',
    mono: 'C',
    logo: 'costco',
  },
  { brand: 'Walmart', names: ['walmart', 'wal mart'], bg: '#0071CE', mono: 'W', logo: 'walmart' },
  { brand: 'Target', names: ['target'], bg: '#CC0000', mark: 'target' },
  { brand: "Sam's Club", names: ['sams club', 'sam s club'], bg: '#0067A0', mark: 'samsclub' },
  {
    brand: 'Whole Foods',
    names: ['whole foods', 'wholefoods'],
    bg: '#00674B',
    mono: 'WF',
    logo: 'wholefoods',
  },
  {
    brand: "Trader Joe's",
    names: ['trader joe', 'trader joes', 'trader joe s'],
    bg: '#C8102E',
    mono: 'TJ',
    logo: 'traderjoes',
  },
  { brand: 'Kroger', names: ['kroger'], bg: '#134B97', mono: 'K', logo: 'kroger' },
  { brand: 'Safeway', names: ['safeway'], bg: '#E21B23', mono: 'S', logo: 'safeway' },
  { brand: 'Loblaws', names: ['loblaws', 'loblaw'], bg: '#E31837', mono: 'L' },
  {
    brand: 'No Frills',
    names: ['no frills', 'nofrills'],
    bg: '#FFE600',
    fg: '#111111',
    mono: 'NF',
  },
  {
    brand: 'Real Canadian Superstore',
    names: ['real canadian superstore', 'rcss'],
    whole: ['superstore'],
    bg: '#E31837',
    mono: 'RC',
  },
  { brand: 'Sobeys', names: ['sobeys'], bg: '#00704A', mono: 'S', logo: 'sobeys' },
  { brand: 'Save-On-Foods', names: ['save on foods'], bg: '#3F9C35', mono: 'SO', logo: 'saveon' },
  { brand: 'FreshCo', names: ['freshco'], bg: '#78BE20', fg: '#111111', mono: 'F' },
  { brand: 'Metro', names: [], whole: ['metro'], bg: '#E2001A', mono: 'M', logo: 'metro' },
  { brand: 'Food Basics', names: ['food basics'], bg: '#00A94F', mono: 'FB' },
  { brand: 'Farm Boy', names: ['farm boy', 'farmboy'], bg: '#00843D', mono: 'FB' },
  { brand: 'Maxi', names: [], whole: ['maxi'], bg: '#E30613', mono: 'MX' },
  { brand: 'IGA', names: ['iga extra'], whole: ['iga'], bg: '#D52B1E', mono: 'IGA' },
  {
    brand: 'T&T',
    names: ['t t', 't and t', 't t supermarket'],
    bg: '#E60012',
    mono: 'T&T',
    logo: 'tnt',
  },
  { brand: 'H Mart', names: ['h mart', 'hmart'], bg: '#E31837', mono: 'H' },
  {
    brand: 'Shoppers Drug Mart',
    names: ['shoppers drug mart'],
    bg: '#D71920',
    mono: 'SDM',
  },
  { brand: 'Publix', names: ['publix'], bg: '#3E9B3A', mono: 'P', logo: 'publix' },
  { brand: 'Wegmans', names: ['wegmans'], bg: '#231F20', mono: 'W' },
  { brand: 'Instacart', names: ['instacart'], bg: '#43B02A', mark: 'instacart' },
  { brand: 'IKEA', names: ['ikea'], bg: '#0058A3', fg: '#FFDB00', mark: 'ikea' },
  { brand: 'Aldi', names: ['aldi', 'aldi sud', 'aldi nord'], bg: '#00005F', mark: 'aldisud' },
  { brand: 'Lidl', names: ['lidl'], bg: '#0050AA', mark: 'lidl' },
  { brand: 'Tesco', names: ['tesco'], bg: '#00539F', mark: 'tesco' },
  { brand: 'Asda', names: ['asda'], bg: '#68A51C', mark: 'asda' },
  {
    brand: "Sainsbury's",
    names: ['sainsburys', 'sainsbury', 'sainsbury s'],
    bg: '#F06C00',
    mono: 'S',
    logo: 'sainsburys',
  },
  { brand: 'Waitrose', names: ['waitrose'], bg: '#5C8B1F', mono: 'W' },
  {
    brand: 'Iceland',
    names: [],
    whole: ['iceland', 'iceland foods'],
    bg: '#CC092F',
    mark: 'iceland',
  },
  { brand: 'Carrefour', names: ['carrefour'], bg: '#004E9F', mark: 'carrefour' },
  { brand: 'Auchan', names: ['auchan'], bg: '#D6180B', mark: 'auchan' },
  { brand: 'REWE', names: ['rewe'], bg: '#CC071E', mark: 'rewe' },
  { brand: 'EDEKA', names: ['edeka'], bg: '#1B66B3', fg: '#FFE500', mark: 'edeka' },
  { brand: 'Kaufland', names: ['kaufland'], bg: '#E10915', mark: 'kaufland' },
  { brand: 'Penny', names: [], whole: ['penny', 'penny markt'], bg: '#CD1414', mark: 'penny' },
  { brand: 'Albert Heijn', names: ['albert heijn'], bg: '#04ACE6', mark: 'albertheijn' },
]

/**
 * The brands and their name aliases. `internal/capture/receipt/stores.go` keeps a Go copy for
 * receipts; both are checked against `internal/capture/receipt/testdata/store_brands.json`.
 */
export const brandAliases = () =>
  brands.map(({ brand, names, whole }) => (whole ? { brand, names, whole } : { brand, names }))

const words = (s: string) =>
  normalize(s)
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

const padded = (s: string) => ` ${words(s)} `

/** The well-known brand a store name is, if any. */
export function brandOf(name: string): Brand | undefined {
  const n = padded(name)
  return brands.find(
    (b) => b.names.some((x) => n.includes(padded(x))) || b.whole?.some((x) => n === padded(x)),
  )
}

// Store colours for stores we don't know: steady per name, readable with white text.
const palette = ['#2344A6', '#0F766E', '#7C3AED', '#B45309', '#BE123C', '#15803D', '#1D4ED8']

const initials = (name: string) => {
  const ws = normalize(name)
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(' ')
    .filter(Boolean)
  const [a = '?', b] = ws
  return (b ? a.charAt(0) + b.charAt(0) : a.slice(0, 2)).toUpperCase()
}

const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)

/** The store name with the brand's words taken out: "Costco Burnaby" → "Burnaby". */
export function nameWithoutBrand(name: string, b: Brand): string {
  const aliases = [...b.names, ...(b.whole ?? []), b.brand]
    .map(words)
    .filter(Boolean)
    .sort((x, y) => y.length - x.length)
  // The name is just the brand, maybe spelled with accents ("Métro") the regex below can't see.
  if (aliases.includes(words(name))) return ''
  for (const a of aliases) {
    const re = new RegExp(`(^|[^a-z0-9])${a.split(' ').join('[^a-z0-9]+')}(?![a-z0-9])`, 'i')
    const m = re.exec(name)
    if (m) {
      const cut = name.slice(0, m.index + (m[1]?.length ?? 0)) + name.slice(m.index + m[0].length)
      return cut.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '').replace(/\s+/g, ' ')
    }
  }
  return name
}

/** How to draw a store: a known brand's look, else its own colour (or one from its name) and initials. */
export function storeLook(store: { name: string; color: string | null }): StoreLook {
  const b = brandOf(store.name)
  if (b) {
    const mark = b.mark ? brandMarks[b.mark] : undefined
    return {
      bg: b.bg,
      fg: b.fg ?? '#FFFFFF',
      path: mark?.path,
      mono: b.mono ?? initials(b.brand),
      brand: b.brand,
      logo: b.logo ? logoUrl(b.logo) : undefined,
      logoAspect: b.logo ? logoAspects[b.logo] : undefined,
      logoOptical: b.logo ? logoOptical[b.logo] : undefined,
      rest: nameWithoutBrand(store.name, b),
    }
  }
  return {
    bg: store.color ?? palette[hash(normalize(store.name)) % palette.length] ?? '#2344A6',
    fg: '#FFFFFF',
    mono: initials(store.name),
  }
}
