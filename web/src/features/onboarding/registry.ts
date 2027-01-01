import { CookingPot, List, type LucideIcon, Plus, Refrigerator, Sparkles } from 'lucide-react'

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

// In tab order (List, Kitchen, +, Cook), with More covered by the first card.
export const tourCards: TourCard[] = [
  {
    id: 'welcome',
    since: 1,
    icon: Sparkles,
    title: 'Welcome to Stockpot',
    body: 'Shop together, know what’s in your kitchen and cook before things go off. Invite people, and find receipts and settings, under More.',
  },
  {
    id: 'shopping',
    since: 1,
    icon: List,
    title: 'List: shop together',
    body: 'One shopping list for the household. Tap Start shopping in the store, tick things off, then Finish trip puts it all in the Kitchen.',
  },
  {
    id: 'inventory',
    since: 1,
    icon: Refrigerator,
    title: 'Kitchen: what you have',
    body: 'Your fridge, freezer and pantry, with what to use soon on top. Fill it shelf by shelf; rough is fine. Swipe something left when it’s low or out and it goes on the List.',
  },
  {
    id: 'add',
    since: 1,
    icon: Plus,
    title: '+ adds to the tab you’re on',
    body: 'On Kitchen it adds to the Kitchen, everywhere else to the List; the label under it says which. Type one item, paste a whole list or scan a barcode.',
  },
  {
    id: 'recipes',
    since: 1,
    icon: CookingPot,
    title: 'Cook: what to make',
    body: 'Tonight’s pick uses what needs eating first. Plan the week, save or import recipes, and put what’s missing on the List.',
  },
]

/** Tip ids start with `tip.`; Settings → Show tips again clears them. */
export type TipId =
  | 'tip.inventory.item'
  | 'tip.kitchen.swipe'
  | 'tip.add.sheet'
  | 'tip.shopping.start'
  | 'tip.recipes.kitchen'
  | 'tip.invite.seats'
  | 'tip.recipes.community'
  | 'tip.recipes.discover'
  | 'tip.recipes.all'
  | 'tip.plan.week'
  | 'tip.receipts.review'
  | 'tip.item.prices'
  | 'tip.apps.connect'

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
    body: 'Use some, move it to another spot or fix its expiry. Use soon at the top shows what to eat first.',
  },
  'tip.kitchen.swipe': {
    added: '2026-12-11',
    title: 'Running low or out?',
    body: 'Swipe a row left and tap Low or Out. Either one puts it on the List, and you can undo it.',
  },
  'tip.add.sheet': {
    added: '2026-12-11',
    title: 'One at a time, or a whole list',
    body: 'Pick a suggestion or press Enter to add exactly what you typed; the sheet stays open for the next one. Got a long list? Paste a list, then check the matches.',
  },
  'tip.shopping.start': {
    added: '2026-12-09',
    title: 'Shopping in the store?',
    body: 'Tap Start shopping. Stockpot learns the order you walk the aisles, and what you buy goes into the Kitchen.',
  },
  'tip.recipes.kitchen': {
    added: '2026-12-09',
    title: 'What can I cook?',
    body: 'Tonight is the best pick for what needs using first. Missing a couple? Add N puts what’s missing on the List.',
  },
  'tip.invite.seats': {
    added: '2026-12-13',
    title: 'Each link is for one person',
    body: 'A family has room for a few people. Unused invites hold a spot until someone joins or you revoke them.',
  },
  'tip.recipes.discover': {
    added: '2026-12-22',
    title: 'New recipes every week',
    body: 'Picked to suit what’s in your Kitchen. Save the ones you like to your recipes; dismissed ones don’t come back.',
  },
  'tip.recipes.all': {
    added: '2026-12-22',
    title: 'My recipes and all recipes',
    body: 'My recipes are the ones your family saved. All recipes has hundreds more to search and save from.',
  },
  'tip.plan.week': {
    added: '2026-12-29',
    title: 'A name is enough',
    body: 'Add any meal to a day, even just its name. Shop for this shows what to buy before anything goes on the List.',
  },
  'tip.receipts.review': {
    added: '2026-12-29',
    title: 'Receipts are for prices',
    body: 'Saving one keeps its prices and photo. Your List and Kitchen only change where you say so.',
  },
  'tip.item.prices': {
    added: '2026-12-30',
    title: 'Prices come from your receipts',
    body: 'All brands of the same food are compared together. Money off is already taken off. Tap a price if something was read wrong.',
  },
  'tip.apps.connect': {
    added: '2027-01-01',
    title: 'You decide what each one can do',
    body: 'An app only gets what you approve, and you can disconnect it here at any time. It stops right away.',
  },
  'tip.recipes.community': {
    added: '2026-12-13',
    title: 'Recipes from everyone',
    body: 'These are recipes people on Stockpot made public. Add one and it’s your own copy to change; their later edits won’t touch it.',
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
    id: '2027-01-02-connected-apps',
    title: 'Add to the List by voice, and connect apps',
    body: 'Settings → Connected apps is where Siri, other apps and your own scripts get to use your List and Kitchen. Each one only does what you allow, and you can cut it off at any time. Add with Siri shows up there once an admin has linked the Shortcut.',
    link: { to: '/settings/apps', label: 'Open Connected apps' },
  },
  {
    id: '2027-01-01-undo-receipt',
    title: 'Undo a receipt and fix it',
    body: 'Undo is on every saved receipt now, however old, and next to new ones in More → Receipts. It puts your List, Kitchen and amounts back and opens the receipt with your choices still picked, so you can fix one thing and save again. Anything you already used stays.',
    link: { to: '/receipts', label: 'Open Receipts' },
  },
  {
    id: '2026-12-30-see-prices',
    title: 'See what an item costs over time',
    body: 'Open an item and tap Last bought. Its prices from every receipt are there, compared by weight or piece across brands and pack sizes, with the last price at each store. Tap a price to fix it.',
    link: { to: '/receipts', label: 'Open Receipts' },
  },
  {
    id: '2026-12-30-restocked',
    title: 'Buying more clears “running low”',
    body: 'When you buy or add something that was running low, it stops showing as low and leaves Due again. If the new one matches what you have (same place, unit and date), they join into one row. Different dates stay separate.',
    link: { to: '/kitchen', label: 'Open the Kitchen' },
  },
  {
    id: '2026-12-29-your-receipts',
    title: 'Receipts keep prices and leave the rest alone',
    body: 'Saving a receipt no longer changes what you already ticked. It asks before crossing things off, and you set how many are yours. More → Receipts has every photo, and an item shows when you last bought it and what you paid.',
    link: { to: '/receipts', label: 'Open Receipts' },
  },
  {
    id: '2026-12-29-meal-planning',
    title: 'Plan your meals',
    body: 'Cook now has a plan for breakfast, lunch and dinner. A name is enough, or pick a recipe or let Plan it for me fill the week, then shop for it.',
    link: { to: '/cook/plan', label: 'Open the plan' },
  },
  {
    id: '2026-12-29-tick-puts-away',
    title: 'Cross it off and it’s put away',
    body: 'Ticking an item on the List without starting a shopping trip now moves it straight into the Kitchen. You’re only asked where it goes if Stockpot doesn’t know, and Undo takes it back.',
    link: { to: '/', label: 'Open the List' },
  },
  {
    id: '2026-12-23-recipe-format',
    title: 'Discover recipes look like yours',
    body: 'Recipes in Discover and All recipes now show ingredient icons and amounts you can scale before saving. Portions, time and better matches are filled in over the next days, also on ones you saved and didn’t change.',
    link: { to: '/cook/recipes?show=all', label: 'Open All recipes' },
  },
  {
    id: '2026-12-22-recipes-all',
    title: 'Browse all recipes',
    body: 'Cook → All recipes has every recipe Discover picks from, hundreds of them. Search by name, cuisine or ingredient, see how much of each you already have, and save the ones you like to My recipes.',
    link: { to: '/cook/recipes?show=all', label: 'Open All recipes' },
  },
  {
    id: '2026-12-22-discover',
    title: 'Discover new recipes every week',
    body: 'Cook now has a Discover section: a few new recipes each week, picked for what’s in your Kitchen. Save the ones you like; they stay out of your recipes until you do.',
    link: { to: '/cook', label: 'Open Cook' },
  },
  {
    id: '2026-12-20-pocket-id',
    title: 'Sign in with J ID',
    body: 'Stockpot now signs you in through J ID, the same account as the other home apps. Your name and passkeys live there; Settings → Profile has a link to change them.',
    link: { to: '/settings/profile', label: 'Open Profile' },
  },
  {
    id: '2026-12-13-families',
    title: 'Invite your people',
    body: 'Owners can invite the people they live with from More → Invite someone, and see how much room the family has left. Each family keeps its own List, Kitchen and recipes.',
    link: { to: '/more', label: 'Open More' },
  },
  {
    id: '2026-12-13-community-recipes',
    title: 'Share recipes with everyone',
    body: 'Open a recipe and turn on Share with everyone on Stockpot. Cook → Community recipes lists what others shared: add one to your recipes and it’s your own copy, matched to your kitchen, to change as you like.',
    link: { to: '/cook/community', label: 'Open Community recipes' },
  },
  {
    id: '2026-12-12-store-logos',
    title: 'Stores with logos, and suggestions as you type',
    body: 'Adding a store now suggests chains near you (Superstore, No Frills, Canadian Tire, Home Depot, Shoppers and many more) with their logos. For a store the app doesn’t know, it looks for a logo in the background and asks you in Stores before using it.',
    link: { to: '/settings/stores', label: 'Open Stores' },
  },
  {
    id: '2026-12-12-finish-trip',
    title: 'Finish a trip in one tap',
    body: 'Shopping mode has big tick targets and an “add or scan” field. Finish trip shows where everything goes and puts it all away in one tap. Snap the receipt to add prices and fix amounts: it matches what you ticked and never adds anything twice.',
    link: { to: '/', label: 'Open the List' },
  },
  {
    id: '2026-12-12-shopping-presence',
    title: 'Show when you’re shopping',
    body: 'Turn on More → Show when I’m shopping and the others in your household see “you’re shopping at Lidl now” on the List, so they can add things in time. Off unless you turn it on.',
    link: { to: '/more', label: 'Open More' },
  },
  {
    id: '2026-12-12-fill-kitchen',
    title: 'Fill your kitchen, shelf by shelf',
    body: 'Stock up the Kitchen in a few minutes: fridge, freezer, pantry, then spices and oils. On each shelf, scan barcodes one after another, search, or tap the usual things. Everything goes in as you go, so you can stop any time.',
    link: { to: '/kitchen/fill', label: 'Fill your kitchen' },
  },
  {
    id: '2026-12-11-plus-sheet',
    title: 'One + for everything',
    body: 'The + adds one item at a time with suggestions, to the List or straight to the Kitchen (it goes to its usual spot with an estimated expiry). Paste a list to add many at once, scan a barcode or snap a receipt from the same sheet.',
  },
  {
    id: '2026-12-11-list-who-added',
    title: 'See who added what to the List',
    body: 'Each item now says who added it, or why it’s there: for a recipe, ran out, or low in the kitchen. A dot marks what others added since you last looked, and one line on top sums it up with what to use soon and tonight’s recipe.',
    link: { to: '/', label: 'Open the List' },
  },
  {
    id: '2026-12-11-kitchen-low-out',
    title: 'Kitchen: Use soon and swipe for Low or Out',
    body: 'Kitchen now starts with what to use soon. Swipe an item left and tap Low or Out: it goes on the List straight away, with Undo if you slipped.',
    link: { to: '/kitchen', label: 'Open the Kitchen' },
  },
  {
    id: '2026-12-11-cook-more',
    title: 'Cook shows what to make tonight',
    body: 'Cook now leads with tonight’s pick, what you can make right now and recipes missing just one or two things (Add puts them on the List). Under More you can invite someone to your household and report a wrong unit, match or icon.',
    link: { to: '/cook', label: 'Open Cook' },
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
