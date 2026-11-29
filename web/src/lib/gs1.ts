/**
 * Barcode parsing: GTIN check digits, UPC-E expansion, in-store
 * (variable-measure) labels, GS1 element strings and Digital Link URLs.
 * Mirrors internal/barcode/gs1.go; both run the shared cases in
 * internal/barcode/testdata/gs1.json, so a change in one fails the other.
 */

export type CodeKind = 'gtin' | 'variable' | 'gs1' | 'other'

export type Code = {
  raw: string
  kind: CodeKind
  /** GTIN-14, `store-local:<item part>` or the trimmed text: the key of household memory. */
  key: string
  gtin?: string
  /** Printed form, e.g. "0 68700 11520 2". */
  display: string
  expiresOn?: string
  expiryKind?: 'use_by' | 'best_before'
  qty?: string
  unit?: string
  lot?: string
}

export type ParseError = 'empty' | 'too_long' | 'check_digit' | 'invalid'

export class BarcodeError extends Error {
  constructor(readonly code: ParseError) {
    super(code)
  }
}

export const STORE_LOCAL_PREFIX = 'store-local:'
export const MAX_RAW_LEN = 512
export const MAX_OTHER_KEY = 200
const GS = '\x1d'

/** Drops leading FNC1 separators. */
const trimGS = (s: string) => {
  let i = 0
  while (s[i] === GS) i++
  return s.slice(i)
}

const isDigits = (s: string) => /^[0-9]+$/.test(s)

/** Whether Open Food Facts may know the code. */
export const lookupable = (c: Code) => c.gtin !== undefined && c.kind !== 'variable'

/** GS1 mod-10 check digit of body (all digits but the check). */
export function checkDigit(body: string): string {
  let sum = 0
  for (let i = 0; i < body.length; i++) {
    let d = body.charCodeAt(body.length - 1 - i) - 48
    if (i % 2 === 0) d *= 3
    sum += d
  }
  return String((10 - (sum % 10)) % 10)
}

const checkOK = (s: string) =>
  s.length >= 2 && isDigits(s) && checkDigit(s.slice(0, -1)) === s.slice(-1)

/** Pads a checked 8/12/13/14-digit GTIN to 14 digits. */
export function gtin14(s: string): string {
  if (!isDigits(s) || ![8, 12, 13, 14].includes(s.length)) throw new BarcodeError('invalid')
  if (!checkOK(s)) throw new BarcodeError('check_digit')
  return s.padStart(14, '0')
}

function display(p: string): string {
  if (p.length === 12) return `${p.slice(0, 1)} ${p.slice(1, 6)} ${p.slice(6, 11)} ${p.slice(11)}`
  if (p.length === 13) return `${p.slice(0, 1)} ${p.slice(1, 7)} ${p.slice(7)}`
  if (p.length === 8) return `${p.slice(0, 4)} ${p.slice(4)}`
  return p
}

function variableKey(printed: string): string | undefined {
  if (printed.length === 12 && printed[0] === '2') return STORE_LOCAL_PREFIX + printed.slice(0, 6)
  if (printed.length === 13 && printed[0] === '2') return STORE_LOCAL_PREFIX + printed.slice(0, 7)
  return undefined
}

function parseGTIN(raw: string, s: string): Code {
  const g = gtin14(s)
  let printed = s
  if (s.length === 14 && s[0] === '0') {
    printed = g.slice(1)
    if (printed[0] === '0') printed = printed.slice(1)
  } else if (s.length === 13 && s[0] === '0') {
    printed = s.slice(1)
  }
  const v = variableKey(printed)
  return { raw, kind: v ? 'variable' : 'gtin', key: v ?? g, gtin: g, display: display(printed) }
}

function parseUPCE(raw: string, input: string): Code {
  let s = input
  let ns = '0'
  let check = ''
  if (s.length === 7) {
    ns = s[0] as string
    s = s.slice(1)
  } else if (s.length === 8) {
    ns = s[0] as string
    check = s[7] as string
    s = s.slice(1, 7)
  } else if (s.length !== 6) {
    throw new BarcodeError('invalid')
  }
  if (ns !== '0' && ns !== '1') throw new BarcodeError('invalid')
  const d = s[5] as string
  let body: string
  if (d <= '2') body = `${s.slice(0, 2)}${d}0000${s.slice(2, 5)}`
  else if (d === '3') body = `${s.slice(0, 3)}00000${s.slice(3, 5)}`
  else if (d === '4') body = `${s.slice(0, 4)}00000${s.slice(4, 5)}`
  else body = `${s.slice(0, 5)}0000${d}`
  body = ns + body
  const cd = checkDigit(body)
  if (check && check !== cd) throw new BarcodeError('check_digit')
  return { ...parseGTIN(raw, body + cd), display: ns + s + cd }
}

type AISpec = { fixed: number } | { max: number }

function aiLength(s: string): [string, AISpec] | undefined {
  if (!/^[0-9]{2}/.test(s)) return undefined
  const two = s.slice(0, 2)
  if (two === '00') return [two, { fixed: 18 }]
  if (['01', '02', '03'].includes(two)) return [two, { fixed: 14 }]
  if (['11', '12', '13', '15', '16', '17'].includes(two)) return [two, { fixed: 6 }]
  if (two === '20') return [two, { fixed: 2 }]
  if (['10', '21', '22'].includes(two)) return [two, { max: 20 }]
  if (['30', '37'].includes(two)) return [two, { max: 8 }]
  if (two[0] === '9') return [two, { max: 90 }]
  if (!/^[0-9]{4}/.test(s)) return undefined
  const [a, b] = [s[0], s[1] as string]
  if (a === '3') {
    if (b >= '1' && b <= '6') return [s.slice(0, 4), { fixed: 6 }]
    if (b === '9') return [s.slice(0, 4), { max: 18 }]
  }
  if (a === '2' && (b === '4' || b === '5')) return [s.slice(0, 3), { max: 30 }]
  if (a === '4') return b === '1' ? [s.slice(0, 3), { fixed: 13 }] : [s.slice(0, 3), { max: 30 }]
  if (a === '7' || a === '8') return [s.slice(0, 4), { max: 30 }]
  return undefined
}

function parseElements(raw: string, input: string): Code {
  const fields = new Map<string, string>()
  let s = input
  if (s.startsWith('(')) {
    while (s.startsWith('(')) {
      const end = s.indexOf(')')
      if (end < 0) break
      const ai = s.slice(1, end)
      s = s.slice(end + 1)
      let next = s.indexOf('(')
      if (next < 0) next = s.length
      fields.set(ai, s.slice(0, next))
      s = s.slice(next)
    }
  } else {
    s = trimGS(s)
    while (s) {
      const spec = aiLength(s)
      if (!spec) break
      const [ai, len] = spec
      s = s.slice(ai.length)
      let v: string
      if ('fixed' in len) {
        if (s.length < len.fixed) break
        v = s.slice(0, len.fixed)
        s = s.slice(len.fixed)
      } else {
        let end = s.indexOf(GS)
        if (end < 0) end = s.length
        end = Math.min(end, len.max)
        v = s.slice(0, end)
        s = s.slice(end)
      }
      fields.set(ai, v)
      s = trimGS(s)
    }
  }
  return fromFields(raw, fields)
}

function gs1Date(v: string): string | undefined {
  if (!/^[0-9]{6}$/.test(v)) return undefined
  const y = 2000 + Number(v.slice(0, 2))
  const m = Number(v.slice(2, 4))
  let d = Number(v.slice(4))
  if (m < 1 || m > 12) return undefined
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  if (d === 0) d = last
  if (d > last) return undefined
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function measure(v: string, decimals: string): string | undefined {
  if (!/^[0-9]{6}$/.test(v) || !/^[0-5]$/.test(decimals)) return undefined
  const n = Number(decimals)
  const whole = v.slice(0, 6 - n).replace(/^0+/, '') || '0'
  const frac = v.slice(6 - n).replace(/0+$/, '')
  if (whole === '0' && !frac) return undefined
  return frac ? `${whole}.${frac}` : whole
}

function fromFields(raw: string, fields: Map<string, string>): Code {
  const g = fields.get('01') ?? fields.get('02')
  if (g === undefined) throw new BarcodeError('invalid')
  const gtin = gtin14(g)
  const c: Code = { raw, kind: 'gs1', key: gtin, gtin, display: `(01) ${gtin}` }
  for (const [ai, kind] of [
    ['17', 'use_by'],
    ['15', 'best_before'],
    ['16', 'best_before'],
  ] as const) {
    const v = fields.get(ai)
    const day = v === undefined ? undefined : gs1Date(v)
    if (day) {
      c.expiresOn = day
      c.expiryKind = kind
      break
    }
  }
  // Go iterates a map; the fixture never has two weights, so order doesn't matter.
  for (const [ai, v] of fields) {
    if (ai.length !== 4 || (!ai.startsWith('310') && !ai.startsWith('320'))) continue
    const q = measure(v, ai[3] as string)
    if (q) {
      c.qty = q
      c.unit = ai.startsWith('320') ? 'lb' : 'kg'
      break
    }
  }
  const lot = fields.get('10')
  if (lot !== undefined) c.lot = lot
  return c
}

function parseDigitalLink(raw: string, u: URL): Code | undefined {
  const segs = u.pathname.replace(/^\/+|\/+$/g, '').split('/')
  const found = segs.findIndex(
    (s, i) => s === '01' && i + 1 < segs.length && isDigits(segs[i + 1] as string),
  )
  if (found < 0) return undefined
  const fields = new Map<string, string>()
  for (let i = found; i + 1 < segs.length; i += 2) {
    const k = segs[i] as string
    if (!isDigits(k)) break
    try {
      fields.set(k, decodeURIComponent(segs[i + 1] as string))
    } catch {
      break
    }
  }
  for (const [k, v] of u.searchParams) if (isDigits(k) && !fields.has(k)) fields.set(k, v)
  try {
    return fromFields(raw, fields)
  } catch {
    return undefined
  }
}

/** Parses a scan. format is the scanner's symbology (BarcodeDetector names), or ''. */
export function parseCode(raw: string, format = ''): Code {
  if ([...raw].length > MAX_RAW_LEN) throw new BarcodeError('too_long')
  let s = raw.trim()
  if (!s) throw new BarcodeError('empty')
  for (const p of [']C1', ']d2', ']Q3', ']e0', ']J1']) {
    if (s.startsWith(p)) return parseElements(raw, s.slice(p.length))
  }
  if (s.startsWith(']') && s.length > 3) s = s.slice(3)
  if (s.startsWith('(')) return parseElements(raw, s)
  if (isDigits(s)) {
    if (format === 'upc_e' && s.length >= 6 && s.length <= 8) return parseUPCE(raw, s)
    if (format === '' && (s.length === 6 || s.length === 7)) {
      try {
        return parseUPCE(raw, s)
      } catch {
        // a short number of some other kind
      }
    }
    if ([8, 12, 13, 14].includes(s.length)) return parseGTIN(raw, s)
    if (s.length > 16 && s.startsWith('01') && checkOK(s.slice(2, 16))) return parseElements(raw, s)
  }
  if (s.includes(GS) && /^[0-9]{2}/.test(s)) return parseElements(raw, s)
  if (/^https?:\/\//i.test(s)) {
    try {
      const code = parseDigitalLink(raw, new URL(s))
      if (code) return code
    } catch {
      // not a URL after all
    }
  }
  const key = [...s].slice(0, MAX_OTHER_KEY).join('').trim()
  return { raw, kind: 'other', key, display: key }
}

/** parseCode that answers undefined instead of throwing. */
export function tryParseCode(raw: string, format = ''): Code | undefined {
  try {
    return parseCode(raw, format)
  } catch {
    return undefined
  }
}

/** Removes spaces and dashes from a code typed by hand. */
export const cleanManual = (s: string) => s.replace(/[\s-]/g, '')
