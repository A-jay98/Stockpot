import { Eye, Receipt, RotateCw, ScanText, ScrollText, Tags } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { type Setting, useSettings } from '../../../admin/api'
import { BarcodeTiles, BarcodeVotes } from '../../../admin/BarcodeTiles'
import {
  type AdminCaptureItem,
  useAdminCapture,
  useCaptureLog,
  useRetryCapture,
} from '../../../admin/capture-api'
import { StepLogDialog } from '../../../admin/ImportLog'
import { SettingEditor } from '../../../admin/SettingsPage'
import { AdminPage, ErrorNote, formatTime, number, Table, Tile } from '../../../admin/ui'
import { ApiError } from '../../../api/problem'
import { Badge, type BadgeProps, Button, toast } from '../../../ui'

const statuses = [
  'committed',
  'review',
  'queued',
  'reading',
  'matching',
  'waiting_quota',
  'needs_input',
  'failed',
  'cancelled',
] as const

const statusTone: Record<string, BadgeProps['tone']> = {
  committed: 'fresh',
  review: 'brand',
  failed: 'expired',
  needs_input: 'soon',
  waiting_quota: 'soon',
}

const modeText: Record<string, string> = {
  vision: 'Photo to the vision model, OCR when it has no quota',
  ocr_text: 'OCR here, only the text goes to a text model',
  ocr_only: 'OCR and rules, no AI',
}

const captureSettings = new Set([
  'flag.capture_receipt',
  'flag.receipt_llm',
  'capture.receipt_mode',
  'flag.voice_input',
  'flag.barcode_lookup',
  'barcode.sources',
  'barcode.upcitemdb_key',
  'barcode.off_base_url',
  'retention.receipt_photo_days',
  'retention.capture_log_days',
])
const isCaptureSetting = (s: Setting) => captureSettings.has(s.key)

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h2 className="t-label m-0 text-ink-muted">{title}</h2>
      {children}
    </section>
  )
}

const sum = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + b, 0)

/**
 * Admin → Capture (architecture-m3 §6): captures by status, receipts that need a look (retry, read
 * log), how receipts are read (flags, mode, Tesseract, vision quota), barcode lookups and settings.
 */
export function CaptureAdmin() {
  const { data: c, error } = useAdminCapture()
  const retry = useRetryCapture()
  const settings = useSettings()
  const [logOf, setLogOf] = useState<AdminCaptureItem | null>(null)
  const log = useCaptureLog(logOf?.id ?? null)

  const doRetry = (id: string) =>
    retry.mutate(id, {
      onSuccess: () => toast({ title: 'Receipt queued again', tone: 'success' }),
      onError: (e) =>
        toast({
          title: 'Could not retry',
          description: e instanceof ApiError ? e.message : 'Check your connection and retry.',
          tone: 'error',
        }),
    })
  const logButton = (f: AdminCaptureItem) => (
    <Button size="sm" variant="secondary" onClick={() => setLogOf(f)}>
      <ScrollText aria-hidden />
      Log
    </Button>
  )

  const ocrDetail = c
    ? c.ocr.available
      ? `tesseract ${c.ocr.version ?? ''} · ${c.ocr.langs.join('+')}`
      : (c.ocr.error ?? 'missing')
    : ''

  return (
    <AdminPage
      title="Capture"
      intro="Receipts, typed lists and barcode scans. Receipts are read by the capture_receipt (vision) or capture_receipt_text LLM features, with Tesseract OCR and rules as the fallback."
    >
      {error && <ErrorNote error={error} />}
      {c && (
        <>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-3">
            <Tile
              icon={Receipt}
              label="Captures, 24 h"
              value={number.format(sum(c.last24h))}
              detail={`${number.format(c.kinds.receipt ?? 0)} receipts · ${number.format(c.kinds.text ?? 0)} typed · ${number.format(c.kinds.barcode ?? 0)} scans in 14 days`}
            />
            <Tile
              icon={Receipt}
              label="Receipt reading"
              value={!c.receipts ? 'Off' : c.llm ? 'AI on' : 'Rules only'}
              tone={!c.receipts ? 'soon' : 'fresh'}
              detail={c.receipts ? modeText[c.mode] : 'Turn on flag.capture_receipt below'}
            />
            <Tile
              icon={Eye}
              label="Vision model"
              value={c.vision ? 'Has quota' : 'Unavailable'}
              tone={c.vision ? 'fresh' : 'soon'}
              detail={c.vision ? 'Receipts go to the vision model' : 'Add a Gemini key in LLM'}
            />
            <Tile
              icon={ScanText}
              label="Tesseract OCR"
              value={c.ocr.available ? 'Ready' : 'Missing'}
              tone={c.ocr.available ? 'fresh' : 'expired'}
              detail={ocrDetail}
            />
            <Tile
              icon={Tags}
              label="Learned receipt lines"
              value={number.format(c.aliases)}
              detail="matched from memory on the next receipt"
            />
          </div>

          <Section title="By status">
            <Table aria-label="Captures by status">
              <thead>
                <tr>
                  <th>Status</th>
                  <th>24 h</th>
                  <th>14 days</th>
                </tr>
              </thead>
              <tbody>
                {statuses.map((s) => (
                  <tr key={s}>
                    <td>
                      <Badge tone={statusTone[s] ?? 'neutral'}>{s}</Badge>
                    </td>
                    <td className="tabular">{number.format(c.last24h[s] ?? 0)}</td>
                    <td className="tabular">{number.format(c.last14d[s] ?? 0)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Section>

          <Section title="Receipts that need a look">
            <Table aria-label="Failed receipts">
              <thead>
                <tr>
                  <th>Updated</th>
                  <th>Household</th>
                  <th>Status</th>
                  <th>Reason</th>
                  <th>Tries</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {c.failures.length === 0 && (
                  <tr>
                    <td colSpan={6} className="text-ink-muted">
                      Nothing failed or waiting.
                    </td>
                  </tr>
                )}
                {c.failures.map((f) => (
                  <tr key={f.id}>
                    <td className="whitespace-nowrap">{formatTime(f.updatedAt)}</td>
                    <td>{f.household}</td>
                    <td>
                      <Badge tone={statusTone[f.status] ?? 'neutral'}>{f.status}</Badge>
                    </td>
                    <td className="max-w-[40ch] truncate text-ink-muted" title={f.detail}>
                      <span className="font-mono text-[12.5px]">{f.code}</span> {f.detail}
                    </td>
                    <td className="tabular">{f.attempts}</td>
                    <td>
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={retry.isPending}
                          onClick={() => doRetry(f.id)}
                        >
                          <RotateCw aria-hidden />
                          Retry
                        </Button>
                        {logButton(f)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Section>

          <Section title="Recent receipts">
            <Table aria-label="Recent receipts">
              <thead>
                <tr>
                  <th>Updated</th>
                  <th>Store</th>
                  <th>Status</th>
                  <th>Photos</th>
                  <th>Matched</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {c.recent.length === 0 && (
                  <tr>
                    <td colSpan={6} className="text-ink-muted">
                      No receipts yet.
                    </td>
                  </tr>
                )}
                {c.recent.map((f) => (
                  <tr key={f.id}>
                    <td className="whitespace-nowrap">{formatTime(f.updatedAt)}</td>
                    <td className="max-w-[24ch] truncate">{f.storeText ?? '—'}</td>
                    <td>
                      <Badge tone={statusTone[f.status] ?? 'neutral'}>{f.status}</Badge>
                    </td>
                    <td className="tabular">{f.photos}</td>
                    <td className="tabular">{f.lines ? `${f.matched} of ${f.lines}` : '—'}</td>
                    <td>{logButton(f)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Section>
        </>
      )}

      <Section title="Barcode lookups">
        <BarcodeTiles />
      </Section>

      <Section title="Barcode votes">
        <BarcodeVotes />
      </Section>

      <StepLogDialog
        open={logOf !== null}
        title="Receipt log"
        description={logOf ? `${logOf.storeText ?? 'Receipt'} · ${logOf.id}` : ''}
        query={log}
        onClose={() => setLogOf(null)}
      />

      <Section title="Settings">
        <ul className="m-0 list-none rounded-lg bg-surface p-0 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
          {settings.error && (
            <li className="px-4 py-3.5">
              <ErrorNote error={settings.error} />
            </li>
          )}
          {(settings.data?.items ?? []).filter(isCaptureSetting).map((s) => (
            <SettingEditor key={s.key} setting={s} />
          ))}
        </ul>
      </Section>
    </AdminPage>
  )
}
