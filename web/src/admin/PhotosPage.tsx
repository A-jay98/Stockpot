import { Hourglass, Images, ScanSearch, Trash2 } from 'lucide-react'
import { ApiError } from '../api/problem'
import { Button, toast } from '../ui'
import { type Setting, useSettings } from './api'
import { useCheckPhotos, usePhotos } from './photos-api'
import { SettingEditor } from './SettingsPage'
import { AdminPage, ErrorNote, formatBytes, formatTime, Table, Tile } from './ui'

const isPhotoSetting = (s: Setting) =>
  s.key === 'flag.photo_cleanup' ||
  s.key === 'retention.unused_photo_days' ||
  s.key === 'retention.receipt_photo_days'

const photos = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'photo' : 'photos'}`

// The job runs once a day, so the time of day would promise too much.
const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

const heading = 't-label m-0 text-ink-muted'

/** Stored photos: what uses them, and the daily cleanup of those nothing uses. */
export function PhotosPage() {
  const { data, error } = usePhotos()
  const check = useCheckPhotos()
  const settings = useSettings()
  const last = data?.runs[0]
  // A failed run may have stopped before it counted anything.
  const counted = data?.runs.find((r) => !r.error) ?? last

  const checkNow = () =>
    check.mutate(undefined, {
      onSuccess: () => toast({ title: 'Checking photos', tone: 'success' }),
      onError: (e) =>
        toast({
          title: 'Could not start the check',
          description: e instanceof ApiError ? e.message : 'Check your connection and retry.',
          tone: 'error',
        }),
    })

  return (
    <AdminPage
      title="Photos"
      intro="Once a day the server looks for stored photos nothing uses any more and deletes those left unused long enough."
      actions={
        <Button onClick={checkNow} disabled={check.isPending}>
          <ScanSearch aria-hidden />
          Check now
        </Button>
      }
    >
      {error && <ErrorNote error={error} />}
      {last?.error && (
        <p
          role="alert"
          className="t-body-sm m-0 rounded-lg bg-surface p-3.5 text-expired shadow-card"
        >
          The last check had problems ({formatTime(last.startedAt)}): {last.error}
        </p>
      )}
      {data && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-3">
          <Tile
            icon={Images}
            label="Stored"
            value={counted ? formatBytes(counted.storedBytes) : '—'}
            detail={
              counted
                ? `${counted.storedFiles.toLocaleString()} files, thumbnails included`
                : 'Not checked yet'
            }
          />
          <Tile
            icon={Hourglass}
            label="Unused"
            value={counted ? photos(counted.unusedPhotos) : '—'}
            detail={counted && counted.unusedPhotos > 0 && formatBytes(counted.unusedBytes)}
          />
          <Tile
            icon={Trash2}
            label="Next deletion"
            value={
              data.enabled
                ? data.nextDeleteAt
                  ? day.format(new Date(data.nextDeleteAt))
                  : 'None'
                : 'Off'
            }
            tone={data.enabled ? undefined : 'soon'}
            detail={
              data.enabled
                ? `After ${data.graceDays} days unused`
                : 'Turn on flag.photo_cleanup below'
            }
          />
        </div>
      )}

      {counted && counted.uses.length > 0 && (
        <section aria-label="Used by" className="flex flex-col gap-2">
          <h2 className={heading}>Used by</h2>
          <Table aria-label="Used by">
            <thead>
              <tr>
                <th>Where</th>
                <th>Photos</th>
                <th>Size</th>
              </tr>
            </thead>
            <tbody>
              {counted.uses.map((u) => (
                <tr key={u.use}>
                  <td>{u.use}</td>
                  <td className="tabular">{u.photos.toLocaleString()}</td>
                  <td className="tabular">{formatBytes(u.bytes)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      )}

      {data && (
        <section aria-label="Checks" className="flex flex-col gap-2">
          <h2 className={heading}>Checks</h2>
          <Table aria-label="Checks">
            <thead>
              <tr>
                <th>Started</th>
                <th>Deleted</th>
                <th>Freed</th>
                <th>Still unused</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {data.runs.length === 0 && (
                <tr>
                  <td colSpan={5} className="text-ink-muted">
                    No checks yet.
                  </td>
                </tr>
              )}
              {data.runs.map((r) => (
                <tr key={r.id}>
                  <td className="whitespace-nowrap">{formatTime(r.startedAt)}</td>
                  <td className="tabular">{r.deleted.toLocaleString()}</td>
                  <td className="tabular">{r.deleted > 0 ? formatBytes(r.freedBytes) : '—'}</td>
                  <td className="tabular">{r.unusedPhotos.toLocaleString()}</td>
                  <td className="max-w-[40ch] truncate text-ink-muted" title={r.error}>
                    {r.error}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      )}

      <section aria-label="Settings" className="flex flex-col gap-2">
        <h2 className={heading}>Settings</h2>
        <ul className="m-0 list-none rounded-lg bg-surface p-0 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
          {settings.error && (
            <li className="px-4 py-3.5">
              <ErrorNote error={settings.error} />
            </li>
          )}
          {(settings.data?.items ?? []).filter(isPhotoSetting).map((s) => (
            <SettingEditor key={s.key} setting={s} />
          ))}
        </ul>
      </section>
    </AdminPage>
  )
}
