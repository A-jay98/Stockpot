import { Loader2, Mic } from 'lucide-react'
import { useEffect, useState } from 'react'
import { ApiError } from '../../../api/problem'
import { cn, toast } from '../../../ui'
import { transcribe } from './api'
import { MAX_SECONDS, useRecorder } from './useRecorder'

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`

/**
 * "Hold to dictate": records while pressed (pointer or Space/Enter), then sends the recording for
 * transcription and hands the text over. The recording is never kept.
 */
export function VoiceButton({
  onText,
  compact = false,
}: {
  onText: (text: string) => void
  /** Just the mic, sized for inside a field; the state is announced, not written out. */
  compact?: boolean
}) {
  const { state, level, start, stop } = useRecorder()
  const [busy, setBusy] = useState(false)
  const recording = state.status === 'recording'
  const denied = state.status === 'denied'
  // The compact mic has no line under it to say the microphone is blocked.
  useEffect(() => {
    if (compact && denied)
      toast({
        title: 'The microphone is blocked. Allow it for this site, or use the keyboard’s mic.',
        tone: 'error',
      })
  }, [compact, denied])

  const release = async () => {
    const blob = await stop()
    if (!blob) return
    setBusy(true)
    try {
      const text = await transcribe(blob)
      if (text) onText(text)
      else toast({ title: "Didn't catch that. Try again, a bit closer.", tone: 'error' })
    } catch (e) {
      toast({
        title:
          e instanceof ApiError && e.status === 503
            ? "Dictation isn't available right now. Type it, or use the keyboard's mic."
            : "Couldn't write that down. Try again.",
        tone: 'error',
      })
    } finally {
      setBusy(false)
    }
  }

  const button = (
    <button
      type="button"
      aria-label="Hold to dictate"
      aria-pressed={recording}
      disabled={busy}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.currentTarget.setPointerCapture(e.pointerId)
        void start()
      }}
      onPointerUp={() => void release()}
      onPointerCancel={() => void release()}
      onKeyDown={(e) => {
        if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
          e.preventDefault()
          void start()
        }
      }}
      onKeyUp={(e) => {
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault()
          void release()
        }
      }}
      onContextMenu={(e) => e.preventDefault()}
      className={cn(
        'grid shrink-0 touch-none select-none place-items-center rounded-full border-0 transition-colors [-webkit-touch-callout:none] [&_svg]:size-5',
        compact ? 'size-9' : 'size-11 shadow-card',
        recording
          ? 'bg-brand text-on-brand'
          : compact
            ? 'bg-transparent text-ink-muted'
            : 'bg-surface text-brand',
      )}
    >
      {busy ? <Loader2 className="animate-spin" aria-hidden /> : <Mic aria-hidden />}
    </button>
  )

  if (compact)
    return (
      <>
        {button}
        <span role="status" className="sr-only">
          {recording ? 'Listening…' : busy ? 'Writing it down…' : ''}
        </span>
      </>
    )

  return (
    <div className="flex items-center gap-3">
      {button}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {recording ? (
          <>
            <span className="text-[13px] font-semibold" role="status">
              Listening… {clock(state.seconds)} / {clock(MAX_SECONDS)}
            </span>
            <span aria-hidden className="h-1.5 overflow-hidden rounded-full bg-surface-2">
              <span
                className="block h-full rounded-full bg-brand transition-[width] duration-75"
                style={{ width: `${Math.round(8 + level * 92)}%` }}
              />
            </span>
          </>
        ) : (
          <span className="text-[13px] text-ink-muted" role={busy ? 'status' : undefined}>
            {busy
              ? 'Writing it down…'
              : state.status === 'denied'
                ? 'The microphone is blocked. Allow it for this site, or use the keyboard’s mic.'
                : 'Hold the mic to dictate instead.'}
          </span>
        )}
      </div>
    </div>
  )
}
