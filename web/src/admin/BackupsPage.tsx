import { DatabaseBackup, ShieldAlert } from 'lucide-react'
import type { ReactNode } from 'react'
import { ApiError } from '../api/problem'
import { Badge, type BadgeProps, Button, toast } from '../ui'
import { type Setting, useSettings } from './api'
import { type BackupRun, useBackupNow, useBackups } from './backups-api'
import { SettingEditor } from './SettingsPage'
import { AdminPage, ErrorNote, formatBytes, formatTime, Table, Tile } from './ui'

const runTone: Record<BackupRun['status'], BadgeProps['tone']> = {
  running: 'brand',
  shipping: 'brand',
  ok: 'fresh',
  failed: 'expired',
}

const errorText = (e: unknown) =>
  e instanceof ApiError ? e.message : 'Could not reach the server. Check your connection and retry.'

const isBackupSetting = (s: Setting) => s.key === 'flag.backups' || s.key.startsWith('backup.')

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h2 className="t-label m-0 text-ink-muted">{title}</h2>
      {children}
    </section>
  )
}

/** Nightly backups through sealpost: status, runs, settings, restore. */
export function BackupsPage() {
  const { data: b, error } = useBackups()
  const now = useBackupNow()
  const settings = useSettings()
  const running = b?.runs.some((r) => r.status === 'running') ?? false
  const lastOk = b?.runs.find((r) => r.status === 'ok')
  const failed = b?.runs[0]?.status === 'failed' ? b.runs[0] : undefined

  const backUp = () =>
    now.mutate(undefined, {
      onSuccess: () => toast({ title: 'Backup queued', tone: 'success' }),
      onError: (e) =>
        toast({ title: 'Could not start a backup', description: errorText(e), tone: 'error' }),
    })

  return (
    <AdminPage
      title="Backups"
      intro="The database and uploaded files, handed to sealpost, which encrypts and ships them."
      actions={
        <Button onClick={backUp} disabled={!b?.configured || running || now.isPending}>
          <DatabaseBackup aria-hidden />
          {running ? 'Backing up…' : 'Back up now'}
        </Button>
      }
    >
      {error && <ErrorNote error={error} />}
      {b && (
        <>
          {failed && (
            <p
              role="alert"
              className="t-body-sm m-0 flex gap-2 rounded-lg bg-surface p-3.5 text-expired shadow-card"
            >
              <ShieldAlert aria-hidden className="size-5 shrink-0" />
              <span>
                The last backup failed ({formatTime(failed.startedAt)}):{' '}
                {failed.error ?? 'unknown error'}
              </span>
            </p>
          )}
          <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-3">
            <Tile
              icon={DatabaseBackup}
              label="Last backup"
              value={lastOk ? formatTime(lastOk.finishedAt ?? lastOk.startedAt) : 'Never'}
              tone={lastOk ? 'fresh' : b.enabled ? 'expired' : undefined}
              detail={lastOk && formatBytes(lastOk.sizeBytes)}
            />
            <Tile
              icon={DatabaseBackup}
              label="Schedule"
              value={b.enabled ? `Nightly ${b.time}` : 'Off'}
              tone={b.enabled ? undefined : 'soon'}
              detail={
                b.enabled
                  ? `${b.timezone}; next ${formatTime(b.nextRunAt)}`
                  : b.configured
                    ? 'Turn on flag.backups below'
                    : 'Set STOCKPOT_BACKUP_SPOOL_DIR on the server first'
              }
            />
          </div>

          <Section title="Runs">
            <Table aria-label="Backup runs">
              <thead>
                <tr>
                  <th>Started</th>
                  <th>Trigger</th>
                  <th>Status</th>
                  <th>Size</th>
                  <th>Version</th>
                  <th>Notes</th>
                </tr>
              </thead>
              <tbody>
                {b.runs.length === 0 && (
                  <tr>
                    <td colSpan={6} className="text-ink-muted">
                      No backups yet.
                    </td>
                  </tr>
                )}
                {b.runs.map((r) => (
                  <tr key={r.id}>
                    <td className="whitespace-nowrap">{formatTime(r.startedAt)}</td>
                    <td>{r.trigger}</td>
                    <td>
                      <Badge tone={runTone[r.status]}>{r.status}</Badge>
                    </td>
                    <td className="tabular">
                      {r.status === 'ok' ? formatBytes(r.sizeBytes) : '—'}
                    </td>
                    <td className="font-mono text-[12.5px]">
                      {r.appVersion}
                      {r.schemaVersion !== undefined && ` · v${r.schemaVersion}`}
                    </td>
                    <td className="max-w-[40ch] truncate text-ink-muted" title={r.error}>
                      {r.error}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Section>
        </>
      )}

      <Section title="Settings">
        <ul className="m-0 list-none rounded-lg bg-surface p-0 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
          {settings.error && (
            <li className="px-4 py-3.5">
              <ErrorNote error={settings.error} />
            </li>
          )}
          {(settings.data?.items ?? []).filter(isBackupSetting).map((s) => (
            <SettingEditor key={s.key} setting={s} />
          ))}
        </ul>
      </Section>

      <Section title="Restore">
        <div className="t-body-sm rounded-lg bg-surface p-4 shadow-card">
          <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-5">
            <li>
              On a new server, create an empty database and fetch a backup with{' '}
              <code>sealpost restore</code>. It needs sealpost's private key, which this server
              never has.
            </li>
            <li>
              Run <code>stockpot restore --from ./run --blob-dir …</code>.
            </li>
          </ol>
          <p className="m-0 mt-2 text-ink-muted">Full steps: docs/restore.md in the repository.</p>
        </div>
      </Section>
    </AdminPage>
  )
}
