import { RotateCw } from 'lucide-react'
import { ApiError } from '../api/problem'
import { Badge, type BadgeProps, Button, toast } from '../ui'
import { type AdminDiscover, useAdminDiscover, useRunDiscover } from './recipes-api'
import { ErrorNote, formatTime, number, Table } from './ui'

type Source = AdminDiscover['sources'][number]

function state(s: Source): [string, BadgeProps['tone']] {
  if (!s.enabled) return ['Off', 'neutral']
  if (!s.ready) return ['Needs a key', 'soon']
  if (s.error) return ['Failing', 'expired']
  return s.refreshedAt ? ['OK', 'fresh'] : ['Not read yet', 'neutral']
}

/** Discover: the sources of new recipes, how they're doing, and a run on demand. */
export function DiscoverSection() {
  const { data: d, error } = useAdminDiscover()
  const run = useRunDiscover()
  const canRun = !!d && d.sources.some((s) => s.enabled && s.ready)
  return (
    <section aria-label="Discover" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <h2 className="t-label m-0 text-ink-muted">Discover</h2>
        <Button
          size="sm"
          variant="secondary"
          disabled={!canRun || run.isPending}
          onClick={() =>
            run.mutate(undefined, {
              onSuccess: () =>
                toast({
                  tone: 'success',
                  title: 'Checking for new recipes',
                  description:
                    'Families that already got this week’s recipes wait until next week.',
                }),
              onError: (e) =>
                toast({
                  tone: 'error',
                  title: 'Could not start',
                  description:
                    e instanceof ApiError ? e.message : 'Check your connection and retry.',
                }),
            })
          }
        >
          <RotateCw aria-hidden />
          Check now
        </Button>
      </div>
      {error && <ErrorNote error={error} />}
      {d && (
        <>
          <p className="t-body-sm m-0 text-ink-muted">
            {d.perWeek > 0
              ? `${number.format(d.perWeek)} new recipes a week for each family.`
              : 'No weekly picks (discover.per_week is 0); All recipes still works.'}{' '}
            {number.format(d.offered)} offered so far, {number.format(d.saved)} saved,{' '}
            {number.format(d.dismissed)} dismissed.
          </p>
          <Table aria-label="Recipe sources">
            <thead>
              <tr>
                <th>Source</th>
                <th>State</th>
                <th>Recipes</th>
                <th>Converted</th>
                <th>Last read</th>
                <th>Error</th>
              </tr>
            </thead>
            <tbody>
              {d.sources.map((s) => {
                const [label, tone] = state(s)
                return (
                  <tr key={s.name}>
                    <td>{s.name}</td>
                    <td>
                      <Badge tone={tone}>{label}</Badge>
                    </td>
                    <td className="tabular">{number.format(s.recipes)}</td>
                    <td className="tabular">{number.format(s.converted)}</td>
                    <td className="whitespace-nowrap">
                      {s.refreshedAt ? formatTime(s.refreshedAt) : '—'}
                    </td>
                    <td className="max-w-[40ch] truncate text-expired" title={s.error ?? undefined}>
                      {s.error}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </Table>
        </>
      )}
    </section>
  )
}
