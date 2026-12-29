/**
 * Every LLM feature and what the app does without AI (quota gone, no provider, or AI turned off).
 * Admin → LLM lists them so it's clear what degrades. Add a row with each new feature.
 */
export const llmFeatures: { name: string; what: string; withoutAI: string }[] = [
  {
    name: 'catalog_enrich',
    what: 'Matches new products to ingredients, categories, icons and shelf life (background).',
    withoutAI: 'Products keep the rule-based match; you can pick the ingredient yourself.',
  },
  {
    name: 'recipes_chat',
    what: 'Answers questions about a recipe and proposes new versions.',
    withoutAI: 'Edit the recipe by hand.',
  },
  {
    name: 'recipes_parse',
    what: 'Reads a recipe from a page without recipe data, a reel caption and transcript, or pasted text.',
    withoutAI:
      'Only pages with recipe data and clearly laid-out pasted text import; the rest wait.',
  },
  {
    name: 'recipes_translate',
    what: 'Translates imported recipes into English, keeping the original.',
    withoutAI: 'The import waits for quota, then translates.',
  },
  {
    name: 'recipes_photo',
    what: 'Reads photos of a cookbook page, card or screenshot.',
    withoutAI: 'Paste the recipe text instead.',
  },
  {
    name: 'recipes_transcribe',
    what: 'Transcribes the spoken recipe in an Instagram reel (needs a provider with an audio model).',
    withoutAI: 'Reels import from the caption alone.',
  },
  {
    name: 'capture_text',
    what: 'Parse-text API: names and places typed items nothing on the phone matched (7-day cache). The + sheet matches pasted lists on the phone and does not call it.',
    withoutAI: 'Rules match what they can; other items are added under the name you typed.',
  },
  {
    name: 'capture_transcribe',
    what: '+ sheet → mic: turns the recording into text (audio is never stored).',
    withoutAI: "The mic button hides; type the list or use the keyboard's mic.",
  },
  {
    name: 'recipes_substitute',
    what: '"Find a swap" for a missing ingredient, using only what is in stock.',
    withoutAI: 'Seeded swaps still show; swap it by hand while you cook.',
  },
  {
    name: 'recipes_scale',
    what: '"Tips for this batch" on a scaled recipe: pan sizes, times, batches, amounts in steps.',
    withoutAI: 'Amounts still scale by the built-in rules; times and pans stay as written.',
  },
  {
    name: 'recipes_convert',
    what: 'Puts Discover recipes in our format: portions, time, clean amounts and matched ingredients (background, once per recipe).',
    withoutAI: 'Rules read the amounts and match most ingredients; portions and time stay unknown.',
  },
  {
    name: 'recipes_ideas',
    what: '"More ideas": up to 3 new recipes from what is in stock and expiring.',
    withoutAI: 'Saved recipes are still ranked by what you have; import or add one.',
  },
  {
    name: 'meals_key_items',
    what: 'Meal plan → "Suggest key items": the main things to buy for a typed meal (30-day cache).',
    withoutAI: 'Add the key items yourself.',
  },
  {
    name: 'meals_recipes',
    what: 'Meal plan → "Find one" and "Describe it": recipe drafts for a typed meal, checked before saving.',
    withoutAI:
      'Matching recipes still show; a description goes into the notes of a new recipe you write.',
  },
  {
    name: 'capture_receipt',
    what: 'Reads receipt photos (vision model): items, sizes, prices, store and date.',
    withoutAI: 'OCR + rules, unmatched lines left for you.',
  },
  {
    name: 'capture_receipt_text',
    what: 'Reads the OCR text of a receipt when no vision model has quota, or in ocr_text mode.',
    withoutAI: 'OCR + rules, unmatched lines left for you.',
  },
  {
    name: 'store_logo',
    what: 'Names the chain behind a store the app doesn’t know, so its logo can be found (background, cached 30 days).',
    withoutAI: 'Only stores named like a Wikipedia article about a shop get a logo.',
  },
  {
    name: 'report_review',
    what: 'Reviews problem reports; applies default-unit fixes it is sure about (background).',
    withoutAI: 'Reports wait on Admin → Reports for you to apply, reject or dismiss.',
  },
]
