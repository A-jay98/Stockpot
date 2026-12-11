import {
  ChefHat,
  type LucideIcon,
  Plus,
  Refrigerator,
  ShoppingBasket,
  Sparkles,
} from 'lucide-react'

// The one place onboarding content lives. Adding a tip or a What's new entry
// for a new feature is an edit here (plus <Tip id=… /> on its screen for a
// tip). See docs/onboarding.md.

/** Bump when the tour changes; cards with a higher `since` show to people who saw an older tour. */
export const TOUR_VERSION = 1

export type TourCard = {
  id: string
  /** The TOUR_VERSION that added the card. */
  since: number
  icon: LucideIcon
  title: string
  body: string
}

export const tourCards: TourCard[] = [
  {
    id: 'welcome',
    since: 1,
    icon: Sparkles,
    title: 'Welcome to Stockpot',
    body: 'Know what’s in your kitchen, shop for what’s missing and cook before things go off. Here’s the quick version.',
  },
  {
    id: 'inventory',
    since: 1,
    icon: Refrigerator,
    title: 'Your inventory',
    body: 'Everything in the fridge, freezer and pantry, with when it expires. You get a heads-up before food goes off.',
  },
  {
    id: 'add',
    since: 1,
    icon: Plus,
    title: 'Quick add',
    body: 'The + button takes a typed or spoken list, a barcode or a receipt photo. Check it once and it’s put away.',
  },
  {
    id: 'shopping',
    since: 1,
    icon: ShoppingBasket,
    title: 'Shopping together',
    body: 'One list for the household. Start shopping in the store, tick things off, and they move into inventory.',
  },
  {
    id: 'recipes',
    since: 1,
    icon: ChefHat,
    title: 'Cook from what you have',
    body: 'Save or import recipes. Stockpot ranks them by what’s in your kitchen and what needs using first.',
  },
]

/** Tip ids start with `tip.`; Settings → Show tips again clears them. */
export type TipId =
  | 'tip.inventory.item'
  | 'tip.add.sheet'
  | 'tip.shopping.start'
  | 'tip.recipes.kitchen'

export type TipDef = {
  /** Day the feature shipped (YYYY-MM-DD). People who already used the app then skip it. */
  added: string
  title: string
  body: string
}

export const tips: Record<TipId, TipDef> = {
  'tip.inventory.item': {
    added: '2026-12-09',
    title: 'Tap an item for more',
    body: 'Use some, move it to another spot or fix its expiry. Sort by Expiry to see what to eat first.',
  },
  'tip.add.sheet': {
    added: '2026-12-11',
    title: 'One at a time, or a whole list',
    body: 'Pick a suggestion or press Enter to add exactly what you typed; the sheet stays open for the next one. Got a long list? Paste a list, then check the matches.',
  },
  'tip.shopping.start': {
    added: '2026-12-09',
    title: 'Shopping in the store?',
    body: 'Tap Start shopping. Stockpot learns the order you walk the aisles, and what you buy goes into inventory.',
  },
  'tip.recipes.kitchen': {
    added: '2026-12-09',
    title: 'What can I cook?',
    body: 'From your kitchen ranks recipes by what you have, using what expires first. Import takes links and reels.',
  },
}

export type WhatsNewEntry = {
  /** `YYYY-MM-DD-slug`; ids sort by date, newest wins. */
  id: string
  title: string
  body: string
  link?: { to: string; label: string }
}

/** Newest first. New users start with everything here marked read. */
export const whatsNew: WhatsNewEntry[] = [
  {
    id: '2026-12-11-plus-sheet',
    title: 'One + for everything',
    body: 'The + adds one item at a time with suggestions, to the List or straight to the Kitchen (it goes to its usual spot with an estimated expiry). Paste a list to add many at once, scan a barcode or snap a receipt from the same sheet.',
  },
  {
    id: '2026-12-11-new-tabs',
    title: 'New tabs: List, Kitchen, Cook, More',
    body: 'The shopping list now opens first. Inventory is Kitchen, Recipes is Cook, and settings, receipts and stores live under More. The + button adds to the tab you’re on: to Kitchen on Kitchen, to the List everywhere else.',
    link: { to: '/', label: 'Open the List' },
  },
  {
    id: '2026-12-11-paste-a-list',
    title: 'Paste a whole shopping list',
    body: 'Tap the list button at the top of the List to paste or type many items at once; you check the matches before they’re added. Picking a suggestion now adds it by its own name, so “tooth” picked as Toothpaste stays Toothpaste.',
    link: { to: '/', label: 'Open List' },
  },
  {
    id: '2026-12-09-tour',
    title: 'A quick tour, and tips as you go',
    body: 'New people get a short tour and one-time tips. Replay it any time from Settings. Also new lately: scan barcodes onto the shopping list, share recipes by link, and dismiss recipe ideas you don’t want.',
    link: { to: '/settings', label: 'Open Settings' },
  },
]

export const latestWhatsNewId =
  whatsNew
    .map((e) => e.id)
    .sort()
    .at(-1) ?? ''
