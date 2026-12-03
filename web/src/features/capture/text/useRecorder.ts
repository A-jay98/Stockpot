import { useCallback, useEffect, useRef, useState } from 'react'

/** Recordings stop at a minute (the server takes 2 MB). */
export const MAX_SECONDS = 60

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

/**
 * Hold-to-dictate: `start` on press, `stop` on release resolves with the recording (null when
 * nothing was recorded). `level` is 0..1 from an analyser, for the meter.
 */
export function useRecorder() {
  const [state, setState] = useState<RecorderState>({ status: 'idle' })
  const [level, setLevel] = useState(0)
  const rec = useRef<{
    recorder?: MediaRecorder
    stream?: MediaStream
    audio?: AudioContext
    raf?: number
    timer?: ReturnType<typeof setTimeout>
    chunks: Blob[]
    wanted: boolean
    done?: (b: Blob | null) => void
  }>({ chunks: [], wanted: false })
  // A recording that hit the time limit while the button was still held: the release takes it.
  const leftover = useRef<Blob | null>(null)

  const cleanup = useCallback(() => {
    const r = rec.current
    if (r.raf) cancelAnimationFrame(r.raf)
    if (r.timer) clearTimeout(r.timer)
    for (const t of r.stream?.getTracks() ?? []) t.stop()
    void r.audio?.close().catch(() => {})
    rec.current = { chunks: [], wanted: false }
    setLevel(0)
  }, [])

  useEffect(() => cleanup, [cleanup])

  const stop = useCallback(
    (): Promise<Blob | null> =>
      new Promise((resolve) => {
        const r = rec.current
        r.wanted = false
        const recorder = r.recorder
        if (!recorder || recorder.state === 'inactive') {
          // Released after the time limit (the recording), or before the mic opened (nothing).
          resolve(leftover.current)
          leftover.current = null
          return
        }
        r.done = resolve
        recorder.stop()
      }),
    [],
  )

  const start = useCallback(async () => {
    if (rec.current.wanted || !canRecord()) return
    rec.current.wanted = true
    leftover.current = null
    setState({ status: 'starting' })
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      rec.current.wanted = false
      setState({ status: 'denied' })
      return
    }
    if (!rec.current.wanted) {
      // Let go while the permission prompt was up.
      for (const t of stream.getTracks()) t.stop()
      setState({ status: 'idle' })
      return
    }
    const mimeType = TYPES.find((t) => MediaRecorder.isTypeSupported?.(t))
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
    const r = rec.current
    r.recorder = recorder
    r.stream = stream
    r.chunks = []
    recorder.ondataavailable = (e) => {
      if (e.data.size) r.chunks.push(e.data)
    }
    recorder.onstop = () => {
      const blob = r.chunks.length
        ? new Blob(r.chunks, { type: recorder.mimeType || mimeType || 'audio/webm' })
        : null
      const done = r.done
      cleanup()
      setState({ status: 'idle' })
      if (done) done(blob)
      else leftover.current = blob
    }
    recorder.start()
    const began = Date.now()
    setState({ status: 'recording', seconds: 0 })
    r.timer = setTimeout(() => {
      if (recorder.state !== 'inactive') recorder.stop()
    }, MAX_SECONDS * 1000)
    // Level meter.
    try {
      const audio = new AudioContext()
      const analyser = audio.createAnalyser()
      analyser.fftSize = 512
      audio.createMediaStreamSource(stream).connect(analyser)
      r.audio = audio
      const data = new Uint8Array(analyser.fftSize)
      let shown = -1
      const tick = () => {
        analyser.getByteTimeDomainData(data)
        let sum = 0
        for (const v of data) sum += ((v - 128) / 128) ** 2
        setLevel(Math.min(1, Math.sqrt(sum / data.length) * 4))
        const s = Math.floor((Date.now() - began) / 1000)
        if (s !== shown) {
          shown = s
          setState({ status: 'recording', seconds: s })
        }
        r.raf = requestAnimationFrame(tick)
      }
      tick()
    } catch {
      // No Web Audio: record without the meter.
    }
  }, [cleanup])

  return { state, level, start, stop }
}
