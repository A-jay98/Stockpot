import { Flashlight, FlashlightOff, Keyboard, ScanBarcode } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { cleanManual } from '../../lib/gs1'
import { Button, cn, Input } from '../../ui'
import { createDedupe, createDetector, DEFAULT_FORMATS, type Detector, type Format } from './detect'

export type ScannerProps = {
  /** A new code (repeats of the same code within 2 s are dropped). */
  onCode: (raw: string, format: string) => void
  formats?: Format[]
  /** Stops decoding (the camera stays on), e.g. while a result card is open. */
  paused?: boolean
  /** Hint under the frame. */
  hint?: string
  className?: string
  /** `dark`: on a full-screen camera overlay (Fill your kitchen): a taller frame, dark fallbacks. */
  tone?: 'default' | 'dark'
}

/** Frame loop budget: ≤ 15 decodes a second. */
const FRAME_MS = 1000 / 15

type CameraState = 'starting' | 'on' | 'denied' | 'unavailable'

/** Short beep and buzz on a hit. */
// One AudioContext, created or resumed on a user tap: iOS keeps contexts
// made outside a gesture silent.
let audio: AudioContext | null = null
function unlockAudio() {
  try {
    const Ctx =
      window.AudioContext ??
      (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return
    audio ??= new Ctx()
    if (audio.state === 'suspended') void audio.resume()
  } catch {
    // audio not available
  }
}

function feedback() {
  try {
    navigator.vibrate?.(40)
  } catch {
    // not supported
  }
  const ac = audio
  if (ac?.state !== 'running') return // the buzz and the card are enough
  try {
    const osc = ac.createOscillator()
    const gain = ac.createGain()
    osc.frequency.value = 1760
    gain.gain.value = 0.08
    osc.connect(gain).connect(ac.destination)
    osc.start()
    osc.stop(ac.currentTime + 0.08)
  } catch {
    // audio blocked
  }
}

/**
 * Camera barcode scanner: rear camera, continuous throttled decode, torch
 * where the camera has one, beep + haptic on a hit. Without a camera (or
 * permission) it falls back to typing the code. Used by Quick add → Scan,
 * "Link barcode" and shopping mode.
 */
export function Scanner({
  onCode,
  formats = DEFAULT_FORMATS,
  paused = false,
  hint,
  className,
  tone = 'default',
}: ScannerProps) {
  const dark = tone === 'dark'
  const video = useRef<HTMLVideoElement>(null)
  const track = useRef<MediaStreamTrack | null>(null)
  const [camera, setCamera] = useState<CameraState>('starting')
  const [torch, setTorch] = useState<boolean | null>(null) // null: no torch
  const [manual, setManual] = useState(false)
  const [typed, setTyped] = useState('')
  const onCodeRef = useRef(onCode)
  onCodeRef.current = onCode
  const pausedRef = useRef(paused)
  pausedRef.current = paused
  const formatsKey = formats.join(',')

  useEffect(() => {
    let stopped = false
    let stream: MediaStream | null = null
    let timer: number | undefined
    const dedupe = createDedupe()
    const md = navigator.mediaDevices
    if (!md?.getUserMedia) {
      setCamera('unavailable')
      return
    }
    unlockAudio() // works when the tap that opened the scanner still counts
    window.addEventListener('pointerdown', unlockAudio)
    const run = async () => {
      try {
        stream = await md.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
          },
        })
      } catch (e) {
        if (!stopped)
          setCamera(
            e instanceof DOMException && e.name === 'NotAllowedError' ? 'denied' : 'unavailable',
          )
        return
      }
      if (stopped) {
        for (const t of stream.getTracks()) t.stop()
        return
      }
      const v = video.current
      const t = stream.getVideoTracks()[0] ?? null
      track.current = t
      const caps = (t?.getCapabilities?.() ?? {}) as { torch?: boolean }
      if (caps.torch) setTorch(false)
      if (v) {
        v.srcObject = stream
        await v.play().catch(() => {})
      }
      setCamera('on')
      let detector: Detector
      try {
        // formats compared by value: a new array literal each render must not restart the camera.
        detector = await createDetector(formatsKey.split(',') as Format[])
      } catch {
        // No decoder (e.g. the wasm could not load offline): release the camera too.
        for (const tr of stream.getTracks()) tr.stop()
        track.current = null
        if (!stopped) {
          setTorch(null)
          setCamera('unavailable')
        }
        return
      }
      const tick = async () => {
        if (stopped) return
        const started = performance.now()
        if (!pausedRef.current && v && v.readyState >= 2) {
          try {
            for (const d of await detector.detect(v)) {
              if (d.rawValue && dedupe(d.rawValue)) {
                feedback()
                onCodeRef.current(d.rawValue, d.format)
                break
              }
            }
          } catch {
            // a frame that fails to decode is just a miss
          }
        }
        timer = window.setTimeout(tick, Math.max(0, FRAME_MS - (performance.now() - started)))
      }
      void tick()
    }
    void run()
    return () => {
      stopped = true
      window.removeEventListener('pointerdown', unlockAudio)
      window.clearTimeout(timer)
      for (const t of stream?.getTracks() ?? []) t.stop()
      track.current = null
      setTorch(null)
    }
  }, [formatsKey])

  const toggleTorch = async () => {
    const t = track.current
    if (!t || torch === null) return
    try {
      await t.applyConstraints({ advanced: [{ torch: !torch } as MediaTrackConstraintSet] })
      setTorch(!torch)
    } catch {
      setTorch(null)
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const code = cleanManual(typed)
    if (!code) return
    onCodeRef.current(code, '')
    setTyped('')
  }

  const noCamera = camera === 'denied' || camera === 'unavailable'
  return (
    <div className={cn('flex flex-col gap-3', className)}>
      {!noCamera && (
        <div
          className={cn(
            'relative grid place-items-center overflow-hidden rounded-lg bg-[#11161d]',
            dark ? 'min-h-[250px] flex-1' : 'h-[250px]',
          )}
        >
          <video
            ref={video}
            className="absolute inset-0 h-full w-full object-cover"
            muted
            playsInline
            aria-label="Camera"
          />
          <div
            aria-hidden
            className="relative h-24 w-[70%] rounded-[12px] border-[3px] border-white shadow-[0_0_0_999px_rgba(0,0,0,.35)]"
          />
          <div
            aria-hidden
            className="absolute top-1/2 right-[18%] left-[18%] h-0.5 bg-[#8AA6F5] shadow-[0_0_12px_#8AA6F5]"
          />
          <p className="absolute right-0 bottom-3 left-0 m-0 text-center text-[13px] text-[#E6ECF2]">
            {camera === 'starting'
              ? 'Starting the camera…'
              : paused
                ? 'Paused'
                : (hint ?? 'Point at a barcode')}
          </p>
          {torch !== null && (
            <button
              type="button"
              onClick={toggleTorch}
              aria-pressed={torch}
              aria-label={torch ? 'Turn the light off' : 'Turn the light on'}
              className="absolute top-3 right-3 grid h-10 w-10 place-items-center rounded-full border-0 bg-black/40 text-white"
            >
              {torch ? <FlashlightOff aria-hidden /> : <Flashlight aria-hidden />}
            </button>
          )}
        </div>
      )}
      {noCamera && (
        <div
          className={cn(
            'flex items-center gap-3 rounded-lg p-4 text-sm',
            dark ? 'bg-[#1D2631] text-[#C7D1DC]' : 'bg-surface-2 text-ink-muted',
          )}
        >
          <ScanBarcode aria-hidden className="shrink-0" />
          <span>
            {camera === 'denied'
              ? 'Stockpot may not use the camera. Allow it in the browser settings, or type the code under the bars.'
              : 'No camera here. Type the code under the bars.'}
          </span>
        </div>
      )}
      {noCamera || manual ? (
        <form onSubmit={submit} className="flex gap-2">
          <Input
            aria-label="Barcode number"
            inputMode="numeric"
            autoComplete="off"
            placeholder="Digits under the bars"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className={cn('flex-1', dark && 'border-[#2A3542] bg-[#1D2631] text-white')}
            autoFocus={manual}
          />
          <Button type="submit" disabled={!cleanManual(typed)}>
            Look up
          </Button>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setManual(true)}
          className={cn(
            'inline-flex items-center gap-2 self-start border-0 bg-transparent p-0 font-semibold text-sm',
            dark ? 'text-[#AFC2F9]' : 'text-brand',
          )}
        >
          <Keyboard aria-hidden className="h-4 w-4" />
          Type the code instead
        </button>
      )}
    </div>
  )
}
