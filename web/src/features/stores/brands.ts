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
  amazon: 2.986,
  bestbuy: 1.711,
  bulkbarn: 6.163,
  calgarycoop: 1.152,
  canadiantire: 4.748,
  costco: 3.614,
  dollarama: 4.806,
  dollartree: 9.684,
  familiprix: 4.936,
  fortinos: 4.256,
  freshco: 2.488,
  hmart: 4.626,
  homedepot: 1.0,
  homesense: 3.767,
  iga: 1.0,
  kroger: 1.213,
  lcbo: 2.989,
  londondrugs: 2.631,
  lowes: 2.181,
  metro: 4.544,
  petsmart: 3.976,
  publix: 4.432,
  safeway: 5.45,
  sainsburys: 5.297,
  saveon: 4.538,
  shoppers: 5.684,
  sobeys: 4.006,
  sportchek: 3.438,
  superstore: 6.061,
  tnt: 6.486,
  traderjoes: 9.206,
  waitrose: 4.449,
  walmart: 5.26,
  wegmans: 2.91,
  wholefoods: 1.462,
  zehrs: 4.588,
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

/**
 * Where a brand has stores: a country (`CA`, `US`, `UK`, `EU`) for a national chain, or Canadian
 * regions (`ON`, `QC`, `BC`, `AB`, `SK`, `MB`, `ATL` for the Atlantic provinces).
 */
export type Area = 'CA' | 'US' | 'UK' | 'EU' | 'ON' | 'QC' | 'BC' | 'AB' | 'SK' | 'MB' | 'ATL'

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
  /** Where it has stores, for suggestions (local brands first). */
  areas: Area[]
  /** What it mostly sells, shown under the name in suggestions. */
  kind?: string
}

const CA_ALL: Area[] = ['CA']

// Brand colours are approximate. Canadian chains first (the app's home), then well-known grocers in
// the US, the UK and Europe. A store matches when its normalized name contains one of `names` as
// whole words ("Costco Burnaby"). Within an area, earlier brands are suggested first.
const brands: Brand[] = [
  // Canada: groceries
  {
    brand: 'Real Canadian Superstore',
    names: ['real canadian superstore', 'rcss'],
    whole: ['superstore'],
    bg: '#E31837',
    mono: 'RC',
    logo: 'superstore',
    areas: ['BC', 'AB', 'SK', 'MB', 'ON'],
  },
  {
    brand: 'Costco',
    names: ['costco', 'costco wholesale'],
    bg: '#E31837',
    mono: 'C',
    logo: 'costco',
    areas: ['CA', 'US', 'UK'],
  },
  {
    brand: 'Walmart',
    names: ['walmart', 'wal mart'],
    bg: '#0071CE',
    mono: 'W',
    logo: 'walmart',
    areas: ['CA', 'US'],
  },
  {
    brand: 'No Frills',
    names: ['no frills', 'nofrills'],
    bg: '#FFE600',
    fg: '#111111',
    mono: 'NF',
    areas: CA_ALL,
  },
  { brand: 'Loblaws', names: ['loblaws', 'loblaw'], bg: '#E31837', mono: 'L', areas: CA_ALL },
  {
    brand: 'Sobeys',
    names: ['sobeys'],
    bg: '#00704A',
    mono: 'S',
    logo: 'sobeys',
    areas: CA_ALL,
  },
  {
    brand: 'Metro',
    names: [],
    whole: ['metro'],
    bg: '#E2001A',
    mono: 'M',
    logo: 'metro',
    areas: ['ON', 'QC'],
  },
  {
    brand: 'Save-On-Foods',
    names: ['save on foods'],
    bg: '#3F9C35',
    mono: 'SO',
    logo: 'saveon',
    areas: ['BC', 'AB', 'SK', 'MB'],
  },
  {
    brand: 'FreshCo',
    names: ['freshco'],
    bg: '#78BE20',
    fg: '#111111',
    mono: 'F',
    logo: 'freshco',
    areas: ['ON', 'BC', 'AB', 'SK', 'MB'],
  },
  { brand: 'Food Basics', names: ['food basics'], bg: '#00A94F', mono: 'FB', areas: ['ON'] },
  {
    brand: 'Safeway',
    names: ['safeway'],
    bg: '#E21B23',
    mono: 'S',
    logo: 'safeway',
    areas: ['BC', 'AB', 'SK', 'MB', 'US'],
  },
  {
    brand: 'T&T',
    names: ['t t', 't and t', 't t supermarket'],
    bg: '#E60012',
    mono: 'T&T',
    logo: 'tnt',
    areas: ['BC', 'AB', 'ON', 'QC'],
    kind: 'Asian supermarket',
  },
  {
    brand: 'Your Independent Grocer',
    names: ['your independent grocer', 'independent grocer', 'yig'],
    bg: '#E31837',
    mono: 'YIG',
    areas: CA_ALL,
  },
  {
    brand: 'Zehrs',
    names: ['zehrs', 'zehrs markets'],
    bg: '#E35205',
    mono: 'Z',
    logo: 'zehrs',
    areas: ['ON'],
  },
  {
    brand: 'Fortinos',
    names: ['fortinos'],
    bg: '#E31837',
    mono: 'F',
    logo: 'fortinos',
    areas: ['ON'],
  },
  {
    brand: 'Valu-mart',
    names: ['valu mart', 'valumart'],
    bg: '#E31837',
    mono: 'V',
    areas: ['ON'],
  },
  {
    brand: 'Atlantic Superstore',
    names: ['atlantic superstore'],
    bg: '#E31837',
    mono: 'AS',
    areas: ['ATL'],
  },
  { brand: 'Wholesale Club', names: ['wholesale club'], bg: '#0B4EA2', mono: 'WC', areas: CA_ALL },
  { brand: 'Provigo', names: ['provigo'], bg: '#E31837', mono: 'P', areas: ['QC'] },
  {
    brand: 'Maxi',
    names: [],
    whole: ['maxi', 'maxi cie'],
    bg: '#E30613',
    mono: 'MX',
    areas: ['QC'],
  },
  { brand: 'Super C', names: ['super c'], bg: '#E2001A', mono: 'SC', areas: ['QC'] },
  {
    brand: 'IGA',
    names: ['iga extra'],
    whole: ['iga'],
    bg: '#D52B1E',
    mono: 'IGA',
    logo: 'iga',
    areas: ['QC', 'ATL', 'US'],
  },
  { brand: 'Foodland', names: ['foodland'], bg: '#E2231A', mono: 'FL', areas: ['ON', 'ATL'] },
  { brand: 'Farm Boy', names: ['farm boy', 'farmboy'], bg: '#00843D', mono: 'FB', areas: ['ON'] },
  { brand: "Longo's", names: ['longos', 'longo s'], bg: '#00703C', mono: 'L', areas: ['ON'] },
  { brand: 'Adonis', names: ['adonis'], bg: '#E31837', mono: 'A', areas: ['QC', 'ON'] },
  {
    brand: 'Thrifty Foods',
    names: ['thrifty foods', 'thriftys', 'thrifty s'],
    bg: '#E2231A',
    mono: 'TF',
    areas: ['BC'],
  },
  {
    brand: 'PriceSmart Foods',
    names: ['pricesmart foods', 'price smart foods'],
    bg: '#E2231A',
    mono: 'PS',
    areas: ['BC'],
  },
  { brand: 'Urban Fare', names: ['urban fare'], bg: '#1A1A1A', mono: 'UF', areas: ['BC'] },
  {
    brand: 'Calgary Co-op',
    names: ['calgary co op', 'calgary coop'],
    bg: '#0072BC',
    mono: 'CC',
    logo: 'calgarycoop',
    areas: ['AB'],
  },
  {
    brand: 'Co-op',
    names: ['co op food', 'coop food'],
    whole: ['co op', 'coop'],
    bg: '#E2231A',
    mono: 'CO',
    areas: ['BC', 'AB', 'SK', 'MB'],
  },
  { brand: 'Giant Tiger', names: ['giant tiger'], bg: '#1A1A1A', mono: 'GT', areas: CA_ALL },
  {
    brand: 'Whole Foods',
    names: ['whole foods', 'wholefoods'],
    bg: '#00674B',
    mono: 'WF',
    logo: 'wholefoods',
    areas: ['CA', 'US', 'UK'],
  },
  {
    brand: 'H Mart',
    names: ['h mart', 'hmart'],
    bg: '#E31837',
    mono: 'H',
    logo: 'hmart',
    areas: ['BC', 'ON', 'US'],
    kind: 'Korean supermarket',
  },
  {
    brand: 'Galleria',
    names: ['galleria supermarket'],
    whole: ['galleria'],
    bg: '#C8102E',
    mono: 'G',
    areas: ['ON'],
    kind: 'Korean supermarket',
  },
  {
    brand: 'Nations Fresh Foods',
    names: ['nations fresh foods', 'nations fresh'],
    bg: '#1A1A1A',
    mono: 'N',
    areas: ['ON'],
  },
  {
    brand: 'Bulk Barn',
    names: ['bulk barn', 'bulkbarn'],
    bg: '#E2231A',
    mono: 'BB',
    logo: 'bulkbarn',
    areas: CA_ALL,
    kind: 'Bulk food',
  },
  {
    brand: 'Amazon',
    names: ['amazon', 'amazon fresh'],
    bg: '#232F3E',
    mono: 'a',
    logo: 'amazon',
    areas: ['CA', 'US', 'UK', 'EU'],
    kind: 'Online',
  },
  {
    brand: 'Instacart',
    names: ['instacart'],
    bg: '#43B02A',
    mark: 'instacart',
    areas: ['CA', 'US'],
  },
  // Canada: pharmacies
  {
    brand: 'Shoppers Drug Mart',
    names: ['shoppers drug mart', 'shoppers'],
    bg: '#D71920',
    mono: 'SDM',
    logo: 'shoppers',
    areas: CA_ALL,
    kind: 'Pharmacy',
  },
  {
    brand: 'Pharmaprix',
    names: ['pharmaprix'],
    bg: '#D71920',
    mono: 'PP',
    areas: ['QC'],
    kind: 'Pharmacy',
  },
  {
    brand: 'Rexall',
    names: ['rexall'],
    bg: '#003DA5',
    mono: 'R',
    areas: CA_ALL,
    kind: 'Pharmacy',
  },
  {
    brand: 'London Drugs',
    names: ['london drugs'],
    bg: '#0055A5',
    mono: 'LD',
    logo: 'londondrugs',
    areas: ['BC', 'AB', 'SK', 'MB'],
    kind: 'Pharmacy',
  },
  {
    brand: 'Jean Coutu',
    names: ['jean coutu'],
    bg: '#0055A5',
    mono: 'JC',
    areas: ['QC'],
    kind: 'Pharmacy',
  },
  {
    brand: 'Uniprix',
    names: ['uniprix'],
    bg: '#00A3E0',
    mono: 'U',
    areas: ['QC'],
    kind: 'Pharmacy',
  },
  {
    brand: 'Familiprix',
    names: ['familiprix'],
    bg: '#E2231A',
    mono: 'FP',
    logo: 'familiprix',
    areas: ['QC'],
    kind: 'Pharmacy',
  },
  // Canada: home, hardware and everything else
  {
    brand: 'Canadian Tire',
    names: ['canadian tire'],
    bg: '#D52B1E',
    mono: 'CT',
    logo: 'canadiantire',
    areas: CA_ALL,
    kind: 'Home & hardware',
  },
  {
    brand: 'The Home Depot',
    names: ['home depot', 'the home depot'],
    bg: '#F96302',
    mono: 'HD',
    logo: 'homedepot',
    areas: ['CA', 'US'],
    kind: 'Hardware',
  },
  {
    brand: 'RONA',
    names: ['rona', 'rona plus'],
    bg: '#003DA5',
    mono: 'R',
    areas: CA_ALL,
    kind: 'Hardware',
  },
  {
    brand: 'Home Hardware',
    names: ['home hardware'],
    bg: '#E2231A',
    mono: 'HH',
    areas: CA_ALL,
    kind: 'Hardware',
  },
  {
    brand: "Lowe's",
    names: ['lowes', 'lowe s'],
    bg: '#004990',
    mono: 'L',
    logo: 'lowes',
    areas: ['US'],
    kind: 'Hardware',
  },
  {
    brand: 'Princess Auto',
    names: ['princess auto'],
    bg: '#E2231A',
    mono: 'PA',
    areas: CA_ALL,
    kind: 'Tools',
  },
  {
    brand: 'IKEA',
    names: ['ikea'],
    bg: '#0058A3',
    fg: '#FFDB00',
    mark: 'ikea',
    areas: ['CA', 'US', 'UK', 'EU'],
    kind: 'Home',
  },
  {
    brand: 'Dollarama',
    names: ['dollarama'],
    bg: '#00A651',
    mono: 'D',
    logo: 'dollarama',
    areas: CA_ALL,
    kind: 'Dollar store',
  },
  {
    brand: 'Dollar Tree',
    names: ['dollar tree'],
    bg: '#00843D',
    mono: 'DT',
    logo: 'dollartree',
    areas: ['CA', 'US'],
    kind: 'Dollar store',
  },
  {
    brand: 'Winners',
    names: [],
    whole: ['winners'],
    bg: '#1A1A1A',
    mono: 'W',
    areas: CA_ALL,
    kind: 'Clothing & home',
  },
  {
    brand: 'HomeSense',
    names: ['homesense', 'home sense'],
    bg: '#A6192E',
    mono: 'HS',
    logo: 'homesense',
    areas: ['CA', 'UK'],
    kind: 'Home',
  },
  {
    brand: 'Marshalls',
    names: ['marshalls'],
    bg: '#1A1A1A',
    mono: 'M',
    areas: ['CA', 'US'],
    kind: 'Clothing & home',
  },
  {
    brand: 'Best Buy',
    names: ['best buy', 'bestbuy'],
    bg: '#0046BE',
    fg: '#FFE000',
    mono: 'BB',
    logo: 'bestbuy',
    areas: ['CA', 'US'],
    kind: 'Electronics',
  },
  {
    brand: 'Staples',
    names: ['staples'],
    bg: '#CC0000',
    mono: 'S',
    areas: ['CA', 'US'],
    kind: 'Office',
  },
  {
    brand: 'Sport Chek',
    names: ['sport chek', 'sportchek'],
    bg: '#E2231A',
    mono: 'SC',
    logo: 'sportchek',
    areas: CA_ALL,
    kind: 'Sports',
  },
  {
    brand: "Mark's",
    names: ['marks work wearhouse'],
    whole: ['marks', 'mark s'],
    bg: '#E2231A',
    mono: 'M',
    areas: CA_ALL,
    kind: 'Clothing',
  },
  {
    brand: 'Indigo',
    names: ['indigo books', 'chapters'],
    whole: ['indigo'],
    bg: '#1A1A1A',
    mark: 'indigo',
    areas: CA_ALL,
    kind: 'Books & gifts',
  },
  {
    brand: 'Michaels',
    names: [],
    whole: ['michaels'],
    bg: '#E2231A',
    mono: 'M',
    areas: ['CA', 'US'],
    kind: 'Crafts',
  },
  {
    brand: 'Pet Valu',
    names: ['pet valu'],
    bg: '#00843D',
    mono: 'PV',
    areas: CA_ALL,
    kind: 'Pets',
  },
  {
    brand: 'PetSmart',
    names: ['petsmart', 'pet smart'],
    bg: '#E31837',
    mono: 'PS',
    logo: 'petsmart',
    areas: ['CA', 'US'],
    kind: 'Pets',
  },
  // Canada: drinks
  {
    brand: 'LCBO',
    names: ['lcbo'],
    bg: '#1A1A1A',
    mono: 'LC',
    logo: 'lcbo',
    areas: ['ON'],
    kind: 'Liquor',
  },
  {
    brand: 'The Beer Store',
    names: ['beer store', 'the beer store'],
    bg: '#E2231A',
    mono: 'BS',
    areas: ['ON'],
    kind: 'Beer',
  },
  {
    brand: 'SAQ',
    names: ['saq'],
    bg: '#5B2333',
    mono: 'SAQ',
    areas: ['QC'],
    kind: 'Liquor',
  },
  {
    brand: 'BC Liquor',
    names: ['bc liquor', 'bc liquor store', 'bc liquor stores'],
    bg: '#003DA5',
    mono: 'BCL',
    areas: ['BC'],
    kind: 'Liquor',
  },
  // United States
  { brand: 'Target', names: ['target'], bg: '#CC0000', mark: 'target', areas: ['US'] },
  {
    brand: "Sam's Club",
    names: ['sams club', 'sam s club'],
    bg: '#0067A0',
    mark: 'samsclub',
    areas: ['US'],
  },
  {
    brand: "Trader Joe's",
    names: ['trader joe', 'trader joes', 'trader joe s'],
    bg: '#C8102E',
    mono: 'TJ',
    logo: 'traderjoes',
    areas: ['US'],
  },
  { brand: 'Kroger', names: ['kroger'], bg: '#134B97', mono: 'K', logo: 'kroger', areas: ['US'] },
  { brand: 'Publix', names: ['publix'], bg: '#3E9B3A', mono: 'P', logo: 'publix', areas: ['US'] },
  {
    brand: 'Wegmans',
    names: ['wegmans'],
    bg: '#231F20',
    mono: 'W',
    logo: 'wegmans',
    areas: ['US'],
  },
  // United Kingdom and Europe
  {
    brand: 'Aldi',
    names: ['aldi', 'aldi sud', 'aldi nord'],
    bg: '#00005F',
    mark: 'aldisud',
    areas: ['US', 'UK', 'EU'],
  },
  { brand: 'Lidl', names: ['lidl'], bg: '#0050AA', mark: 'lidl', areas: ['US', 'UK', 'EU'] },
  { brand: 'Tesco', names: ['tesco'], bg: '#00539F', mark: 'tesco', areas: ['UK'] },
  { brand: 'Asda', names: ['asda'], bg: '#68A51C', mark: 'asda', areas: ['UK'] },
  {
    brand: "Sainsbury's",
    names: ['sainsburys', 'sainsbury', 'sainsbury s'],
    bg: '#F06C00',
    mono: 'S',
    logo: 'sainsburys',
    areas: ['UK'],
  },
  {
    brand: 'Waitrose',
    names: ['waitrose'],
    bg: '#5C8B1F',
    mono: 'W',
    logo: 'waitrose',
    areas: ['UK'],
  },
  {
    brand: 'Iceland',
    names: [],
    whole: ['iceland', 'iceland foods'],
    bg: '#CC092F',
    mark: 'iceland',
    areas: ['UK'],
  },
  { brand: 'Carrefour', names: ['carrefour'], bg: '#004E9F', mark: 'carrefour', areas: ['EU'] },
  { brand: 'Auchan', names: ['auchan'], bg: '#D6180B', mark: 'auchan', areas: ['EU'] },
  { brand: 'REWE', names: ['rewe'], bg: '#CC071E', mark: 'rewe', areas: ['EU'] },
  { brand: 'EDEKA', names: ['edeka'], bg: '#1B66B3', fg: '#FFE500', mark: 'edeka', areas: ['EU'] },
  { brand: 'Kaufland', names: ['kaufland'], bg: '#E10915', mark: 'kaufland', areas: ['EU'] },
  {
    brand: 'Penny',
    names: [],
    whole: ['penny', 'penny markt'],
    bg: '#CD1414',
    mark: 'penny',
    areas: ['EU'],
  },
  {
    brand: 'Albert Heijn',
    names: ['albert heijn'],
    bg: '#04ACE6',
    mark: 'albertheijn',
    areas: ['EU'],
  },
]

/**
 * The brands and their name aliases. `internal/capture/receipt/stores.go` keeps a Go copy for
 * receipts; both are checked against `internal/capture/receipt/testdata/store_brands.json`.
 */
export const brandAliases = () =>
  brands.map(({ brand, names, whole, logo }) => ({
    brand,
    names,
    ...(whole ? { whole } : {}),
    ...(logo ? { logo: true } : {}),
  }))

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

const countryOf = (a: Area): Area => (['CA', 'US', 'UK', 'EU'].includes(a) ? a : 'CA')

/**
 * Where the phone probably is, from its time zone and language (no location lookup): a Canadian
 * region, or a country. Quebec shares Toronto's time zone, so French there means Quebec.
 */
export function guessArea(
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? '',
  language = typeof navigator === 'undefined' ? 'en' : navigator.language,
): Area | undefined {
  const tz = timeZone.replace(/^America\//, '')
  const fr = language.toLowerCase().startsWith('fr')
  if (/^(Toronto|Montreal|Nipigon|Thunder_Bay|Rainy_River|Atikokan|Iqaluit)$/.test(tz))
    return fr ? 'QC' : 'ON'
  if (/^(Vancouver|Dawson_Creek|Fort_Nelson|Creston|Whitehorse|Dawson)$/.test(tz)) return 'BC'
  if (/^(Edmonton|Yellowknife|Inuvik|Cambridge_Bay)$/.test(tz)) return 'AB'
  if (/^(Regina|Swift_Current)$/.test(tz)) return 'SK'
  if (/^(Winnipeg|Rankin_Inlet|Resolute)$/.test(tz)) return 'MB'
  if (/^(Halifax|Moncton|Glace_Bay|Goose_Bay|St_Johns|Blanc-Sablon)$/.test(tz)) return 'ATL'
  if (/^(Canada\/)/.test(timeZone)) return 'CA'
  if (
    timeZone.startsWith('America/') ||
    timeZone.startsWith('US/') ||
    timeZone.startsWith('Pacific/Honolulu')
  )
    return 'US'
  if (timeZone === 'Europe/London') return 'UK'
  if (timeZone.startsWith('Europe/')) return 'EU'
  return undefined
}

/** 2 = has stores where the phone is (its region, or all of its country), 1 = elsewhere in the country, 0 = abroad. */
function localness(b: Brand, area: Area | undefined = 'CA'): number {
  const country = countryOf(area)
  if (b.areas.includes(area) || b.areas.includes(country)) return 2
  if (area === country && b.areas.some((a) => countryOf(a) === country)) return 2
  return b.areas.some((a) => countryOf(a) === country) ? 1 : 0
}

/** A brand offered while typing a store's name. */
export type BrandSuggestion = { brand: string; kind?: string; local: boolean }

/**
 * Brands whose name starts with what was typed (or has a word that does), local ones first. With
 * nothing typed, the local brands in catalogue order (for one-tap adds). `skip` leaves out names
 * the household already has.
 */
export function suggestBrands(
  typed: string,
  { area = guessArea(), limit = 6, skip = [] as string[] } = {},
): BrandSuggestion[] {
  const q = words(typed)
  const have = new Set(skip.map((n) => brandOf(n)?.brand ?? words(n)))
  const scored = brands
    .filter((b) => !have.has(b.brand))
    .map((b, i) => {
      const local = localness(b, area)
      const all = [b.brand, ...b.names, ...(b.whole ?? [])].map(words)
      let match = 0
      if (!q) match = local === 2 ? 1 : 0
      else if (all.some((n) => n.startsWith(q))) match = 3
      else if (all.some((n) => n.split(' ').some((w) => w.startsWith(q)))) match = 2
      return { b, i, local, match }
    })
    .filter((x) => x.match > 0 && (q.length >= 2 || x.local > 0))
    .sort((x, y) => y.match - x.match || y.local - x.local || x.i - y.i)
  return scored
    .slice(0, limit)
    .map(({ b, local }) => ({ brand: b.brand, kind: b.kind, local: local === 2 }))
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

/** What storeLook reads from a store row; the logo fields are the background search's (storelogo). */
export type StoreLookInput = {
  name: string
  color: string | null
  logoState?: string | null
  logoBlob?: string | null
  logoAspect?: number | null
}

/**
 * How to draw a store: a known brand's look, else its own colour (or one from its name) and
 * initials, with the logo the household accepted from the background search, if any.
 */
export function storeLook(store: StoreLookInput): StoreLook {
  const b = brandOf(store.name)
  if (b && (b.logo || !acceptedLogo(store))) {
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
  const own = {
    bg: b?.bg ?? store.color ?? palette[hash(normalize(store.name)) % palette.length] ?? '#2344A6',
    fg: b?.fg ?? '#FFFFFF',
    mono: b?.mono ?? initials(store.name),
  }
  const found = acceptedLogo(store)
  if (found)
    return {
      ...own,
      brand: b?.brand ?? store.name,
      logo: found.url,
      logoAspect: found.aspect,
      rest: '',
    }
  return own
}

/** The accepted logo the background search found for a store. */
function acceptedLogo(store: StoreLookInput) {
  if (store.logoState !== 'accepted' || !store.logoBlob) return undefined
  // Same URL as lib/photos blobUrl (not imported: it would pull the API client into every chip).
  return { url: `/api/v1/blobs/${store.logoBlob}`, aspect: store.logoAspect ?? 1 }
}
