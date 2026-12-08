import type { Recipe, RecipeStep, RecipeVersion } from '../../offline/replica'
import { versionRawLines } from './commands'

/**
 * A recipe packed into a link: `/r#<format><base64url data>`. The data lives in the fragment, so it
 * never reaches the server or its logs; the receiver's browser unpacks it and the import goes
 * through the normal `recipe.create` command. Photos and per-household matches are left out.
 *
 * Formats: `1` = deflate-raw compressed JSON, `0` = plain JSON (browsers without
 * CompressionStream).
 */
export type SharedRecipe = {
  title: string
  subtitle?: string | null
  servings?: number | null
  totalMinutes?: number | null
  /** Raw lines in order, section headers ("For the rice:") included. */
  ingredients: string[]
  steps: RecipeStep[]
  notes?: string | null
  tags?: string[]
  sourceUrl?: string | null
}

export const SHARE_PATH = '/r'

// Generous caps: the server validates the real limits on import. These only stop a hostile link
// from making the browser inflate something huge.
const MAX_FRAGMENT = 64 * 1024
const MAX_JSON = 512 * 1024

/** Short keys keep links short; this is the wire shape. */
type Wire = {
  t: string
  s?: string
  p?: number
  m?: number
  i: string[]
  st: ([string] | [string, number])[]
  n?: string
  g?: string[]
  u?: string
}

export function sharedFrom(recipe: Recipe, version: RecipeVersion): SharedRecipe {
  return {
    title: version.title,
    subtitle: recipe.subtitle,
    servings: version.servings,
    totalMinutes: version.totalMinutes,
    ingredients: versionRawLines(version.ingredients),
    steps: version.steps,
    notes: version.notes,
    tags: recipe.tags,
    sourceUrl: recipe.sourceUrl,
  }
}

function toWire(r: SharedRecipe): Wire {
  const w: Wire = {
    t: r.title,
    i: r.ingredients,
    st: r.steps.map((s) => (s.minutes ? [s.text, s.minutes] : [s.text])),
  }
  if (r.subtitle) w.s = r.subtitle
  if (r.servings) w.p = r.servings
  if (r.totalMinutes) w.m = r.totalMinutes
  if (r.notes) w.n = r.notes
  if (r.tags?.length) w.g = r.tags
  if (r.sourceUrl) w.u = r.sourceUrl
  return w
}

const str = (v: unknown): v is string => typeof v === 'string'
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0

function fromWire(v: unknown): SharedRecipe | null {
  if (!v || typeof v !== 'object') return null
  const w = v as Record<string, unknown>
  if (!str(w.t) || !w.t.trim() || !Array.isArray(w.i) || !w.i.every(str)) return null
  if (!Array.isArray(w.st)) return null
  const steps: RecipeStep[] = []
  for (const s of w.st) {
    if (!Array.isArray(s) || !str(s[0])) return null
    steps.push(num(s[1]) ? { text: s[0], minutes: Math.round(s[1]) } : { text: s[0] })
  }
  let sourceUrl: string | null = null
  if (str(w.u)) {
    try {
      const u = new URL(w.u)
      if (u.protocol === 'https:' || u.protocol === 'http:') sourceUrl = u.href
    } catch {
      // not a URL: drop it
    }
  }
  return {
    title: w.t.trim(),
    subtitle: str(w.s) ? w.s : null,
    servings: num(w.p) ? Math.round(w.p) : null,
    totalMinutes: num(w.m) ? Math.round(w.m) : null,
    ingredients: w.i,
    steps,
    notes: str(w.n) ? w.n : null,
    tags: Array.isArray(w.g) ? w.g.filter(str) : [],
    sourceUrl,
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
    return Uint8Array.from(bin, (c) => c.charCodeAt(0))
  } catch {
    return null
  }
}

async function readAll(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > limit) {
      await reader.cancel()
      throw new Error('too large')
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.length
  }
  return out
}

const canCompress = () =>
  typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined'

const streamOf = (bytes: Uint8Array<ArrayBuffer>) =>
  new ReadableStream<BufferSource>({
    start(c) {
      c.enqueue(bytes)
      c.close()
    },
  })

/** The link's fragment (without `#`). */
export async function encodeShare(r: SharedRecipe): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(toWire(r)))
  if (!canCompress()) return `0${toBase64Url(json)}`
  const packed = await readAll(
    streamOf(json).pipeThrough(new CompressionStream('deflate-raw')),
    MAX_JSON,
  )
  return `1${toBase64Url(packed)}`
}

/** Unpacks a fragment (with or without `#`); null when it isn't a recipe link we understand. */
export async function decodeShare(fragment: string): Promise<SharedRecipe | null> {
  const s = fragment.replace(/^#/, '')
  if (s.length < 2 || s.length > MAX_FRAGMENT) return null
  const bytes = fromBase64Url(s.slice(1))
  if (!bytes) return null
  try {
    let json: Uint8Array<ArrayBuffer>
    if (s[0] === '0') json = bytes
    else if (s[0] === '1' && canCompress())
      json = await readAll(
        streamOf(bytes).pipeThrough(new DecompressionStream('deflate-raw')),
        MAX_JSON,
      )
    else return null
    return fromWire(JSON.parse(new TextDecoder().decode(json)))
  } catch {
    return null
  }
}

export async function shareUrl(r: SharedRecipe, origin = window.location.origin): Promise<string> {
  return `${origin}${SHARE_PATH}#${await encodeShare(r)}`
}
