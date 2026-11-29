/**
 * Barcode detection behind one interface: the browser's BarcodeDetector where
 * it exists (Android Chrome), else zxing-cpp compiled to WebAssembly (iPhone
 * Safari has no BarcodeDetector). The zxing chunk and its .wasm load on first
 * use; the .wasm is self-hosted and cached by the service worker, so scanning
 * keeps working offline.
 */

/** BarcodeDetector format names; the parser (lib/gs1) takes the same names. */
export type Format = 'ean_13' | 'ean_8' | 'upc_a' | 'upc_e' | 'code_128' | 'qr_code' | 'data_matrix'

export const DEFAULT_FORMATS: Format[] = [
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'code_128',
  'qr_code',
  'data_matrix',
]

export type Detection = { rawValue: string; format: string }

export type Detector = {
  kind: 'native' | 'zxing'
  /** Decodes one frame; [] when nothing was found. */
  detect(source: HTMLVideoElement): Promise<Detection[]>
}

type NativeDetector = { detect(source: CanvasImageSource): Promise<Detection[]> }
type NativeDetectorClass = {
  new (options: { formats: string[] }): NativeDetector
  getSupportedFormats?: () => Promise<string[]>
}

const zxingNames: Record<string, Format> = {
  EAN13: 'ean_13',
  EAN8: 'ean_8',
  UPCA: 'upc_a',
  UPCE: 'upc_e',
  Code128: 'code_128',
  QRCode: 'qr_code',
  DataMatrix: 'data_matrix',
}
const zxingFormats = Object.fromEntries(Object.entries(zxingNames).map(([k, v]) => [v, k]))

/** Long side the zxing path decodes at: enough for EAN bars, cheap on phones. */
const ZXING_MAX_SIDE = 1280

async function nativeDetector(formats: Format[]): Promise<Detector | undefined> {
  const Native = (globalThis as { BarcodeDetector?: NativeDetectorClass }).BarcodeDetector
  if (!Native) return undefined
  try {
    const supported = (await Native.getSupportedFormats?.()) ?? formats
    const usable = formats.filter((f) => supported.includes(f))
    // Without the retail formats the native detector is no use for groceries.
    if (!usable.includes('ean_13')) return undefined
    const d = new Native({ formats: usable })
    return { kind: 'native', detect: (video) => d.detect(video) }
  } catch {
    return undefined
  }
}

async function zxingDetector(formats: Format[]): Promise<Detector> {
  const [{ prepareZXingModule, readBarcodes }, { default: wasmUrl }] = await Promise.all([
    import('zxing-wasm/reader'),
    import('zxing-wasm/reader/zxing_reader.wasm?url'),
  ])
  prepareZXingModule({
    overrides: {
      locateFile: (path: string, prefix: string) =>
        path.endsWith('.wasm') ? wasmUrl : prefix + path,
    },
  })
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  const wanted = formats.map((f) => zxingFormats[f]).filter(Boolean) as never[]
  return {
    kind: 'zxing',
    async detect(video) {
      const w = video.videoWidth
      const h = video.videoHeight
      if (!ctx || !w || !h) return []
      const scale = Math.min(1, ZXING_MAX_SIDE / Math.max(w, h))
      canvas.width = Math.round(w * scale)
      canvas.height = Math.round(h * scale)
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const results = await readBarcodes(ctx.getImageData(0, 0, canvas.width, canvas.height), {
        formats: wanted,
        tryHarder: true,
        maxNumberOfSymbols: 1,
      })
      return results
        .filter((r) => r.isValid && r.text)
        .map((r) => ({ rawValue: r.text, format: zxingNames[r.format] ?? r.format }))
    },
  }
}

/** The best detector this browser has. */
export async function createDetector(formats: Format[] = DEFAULT_FORMATS): Promise<Detector> {
  return (await nativeDetector(formats)) ?? zxingDetector(formats)
}

/**
 * Drops repeats: the same code within `ms` (a scanner sees one pack many
 * times a second) counts once.
 */
export function createDedupe(ms = 2000, now: () => number = Date.now) {
  let last = ''
  let at = Number.NEGATIVE_INFINITY
  return (code: string): boolean => {
    const t = now()
    if (code === last && t - at < ms) {
      at = t
      return false
    }
    last = code
    at = t
    return true
  }
}
