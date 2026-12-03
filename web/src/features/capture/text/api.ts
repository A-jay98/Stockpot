import { useQuery } from '@tanstack/react-query'
import { api, unwrap } from '../../../api/client'
import { useOnline } from '../../../pwa/useOnline'
import type { TextGuess } from './match'

/** Whether "Hold to dictate" can work now (flag on, a provider can transcribe, online). */
export function useVoiceAvailable(): boolean {
  const online = useOnline()
  const q = useQuery({
    queryKey: ['capture', 'options'],
    enabled: online,
    staleTime: 5 * 60 * 1000,
    retry: false,
    queryFn: () => unwrap(api.GET('/v1/capture/options')),
  })
  return online && !!q.data?.voice
}

/** Asks the server about lines the device couldn't match (resolver, then the LLM). */
export async function guessLines(lines: string[], signal?: AbortSignal): Promise<TextGuess[]> {
  const r = await unwrap(api.POST('/v1/capture/parse-text', { body: { lines }, signal }))
  return r.items
}

/** The audio type the server takes for a recording ("audio/webm;codecs=opus" → "audio/webm"). */
export const audioType = (t: string) => t.split(';')[0]?.trim().toLowerCase() || 'audio/webm'

/** Speech to text. The recording isn't kept anywhere. */
export async function transcribe(audio: Blob): Promise<string> {
  const body = await audio.arrayBuffer()
  const r = await unwrap(
    api.POST('/v1/capture/transcribe', {
      body: body as never,
      bodySerializer: (b: unknown) => b as never,
      headers: { 'Content-Type': audioType(audio.type) },
    }),
  )
  return r.text
}
