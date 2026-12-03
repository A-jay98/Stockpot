import { useCallback, useEffect, useRef, useState } from 'react'

/** Recordings stop at a minute (the server takes 2 MB). */
export const MAX_SECONDS = 60
/** Speech needs little: 64 kbps keeps a minute well under 2 MB in every browser. */
const BITS_PER_SECOND = 64_000

/** What MediaRecorder can make, best first: webm/opus (Chrome, Firefox), mp4/aac (Safari). */
const TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']

export const canRecord = () =>
  typeof window !== 'undefined' &&
  typeof window.MediaRecorder !== 'undefined' &&
  !!navigator.mediaDevices?.getUserMedia

export type RecorderState =
  | { status: 'idle' }
  | { status: 'starting' }
  | { status: 'recording'; seconds: number }
  | { status: 'denied' }

/** One press of the button. Each has its own context, so a late event of an old one can't touch a new one. */
type Take = {
  /** The button is still held. */
  held: boolean
  stream?: MediaStream
  recorder?: MediaRecorder
  audio?: AudioContext
  raf?: number
  timer?: ReturnType<typeof setTimeout>
  chunks: Blob[]
  /** Set once the recording is complete (onstop fired). */
  blob?: Blob | null
  /** The release waiting for the recording. */
  done?: (b: Blob | null) => void
}

function release(t: Take) {
  if (t.raf) cancelAnimationFrame(t.raf)
  if (t.timer) clearTimeout(t.timer)
  for (const tr of t.stream?.getTracks() ?? []) tr.stop()
  void t.audio?.close().catch(() => {})
}

/**
 * Hold-to-dictate: `start` on press, `stop` on release resolves with the recording (null when
 * nothing was recorded). `level` is 0..1 from an analyser, for the meter.
 */
export function useRecorder() {
  const [state, setState] = useState<RecorderState>({ status: 'idle' })
  const [level, setLevel] = useState(0)
  const take = useRef<Take | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      const t = take.current
      if (t) {
        t.held = false
        if (t.recorder && t.recorder.state !== 'inactive') t.recorder.stop()
        release(t)
      }
    }
  }, [])

  const stop = useCallback(
    (): Promise<Blob | null> =>
      new Promise((resolve) => {
        const t = take.current
        if (!t) {
          resolve(null)
          return
        }
        t.held = false
        if (t.blob !== undefined) {
          // The time limit already ended it.
          take.current = null
          resolve(t.blob)
          return
        }
        if (!t.recorder) {
          // Let go before the mic opened: start() drops the stream.
          take.current = null
          resolve(null)
          return
        }
        t.done = resolve
        if (t.recorder.state !== 'inactive') t.recorder.stop()
      }),
    [],
  )

  const start = useCallback(async () => {
    if (!canRecord() || take.current) return
    const t: Take = { held: true, chunks: [] }
    take.current = t
    setState({ status: 'starting' })
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      if (take.current === t) take.current = null
      if (mounted.current) setState({ status: 'denied' })
      return
    }
    if (!t.held || take.current !== t) {
      // Let go while the permission prompt was up.
      for (const tr of stream.getTracks()) tr.stop()
      if (mounted.current && !take.current) setState({ status: 'idle' })
      return
    }
    const mimeType = TYPES.find((m) => MediaRecorder.isTypeSupported?.(m))
    const recorder = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: BITS_PER_SECOND,
    })
    t.stream = stream
    t.recorder = recorder
    recorder.ondataavailable = (e) => {
      if (e.data.size) t.chunks.push(e.data)
    }
    recorder.onstop = () => {
      t.blob = t.chunks.length
        ? new Blob(t.chunks, { type: recorder.mimeType || mimeType || 'audio/webm' })
        : null
      release(t)
      if (take.current === t && mounted.current) {
        setLevel(0)
        setState({ status: 'idle' })
      }
      if (t.done) {
        if (take.current === t) take.current = null
        t.done(t.blob)
      }
      // Otherwise the button is still held: the release picks up t.blob.
    }
    recorder.start()
    const began = Date.now()
    setState({ status: 'recording', seconds: 0 })
    t.timer = setTimeout(() => {
      if (recorder.state !== 'inactive') recorder.stop()
    }, MAX_SECONDS * 1000)
    // Level meter.
    try {
      const audio = new AudioContext()
      const analyser = audio.createAnalyser()
      analyser.fftSize = 512
      audio.createMediaStreamSource(stream).connect(analyser)
      t.audio = audio
      const data = new Uint8Array(analyser.fftSize)
      let shown = -1
      const tick = () => {
        if (t.blob !== undefined || !mounted.current) return
        analyser.getByteTimeDomainData(data)
        let sum = 0
        for (const v of data) sum += ((v - 128) / 128) ** 2
        setLevel(Math.min(1, Math.sqrt(sum / data.length) * 4))
        const s = Math.floor((Date.now() - began) / 1000)
        if (s !== shown) {
          shown = s
          setState({ status: 'recording', seconds: s })
        }
        t.raf = requestAnimationFrame(tick)
      }
      tick()
    } catch {
      // No Web Audio: record without the meter.
    }
  }, [])

  return { state, level, start, stop }
}
