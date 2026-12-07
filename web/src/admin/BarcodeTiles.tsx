import { ScanBarcode, Vote } from 'lucide-react'
import { type BarcodeProvider, providerName } from '../features/scan/providers'
import { Badge } from '../ui'
import { useAdminBarcodes, useAdminBarcodeVotes } from './barcodes-api'
import { ErrorNote, formatTime, number, Table, Tile } from './ui'

const pct = (n: number, of: number) => (of > 0 ? `${Math.round((n / of) * 100)}%` : '–')

/** Barcode lookups over 7 days: hit rate (memory + online databases), usage, and votes. */
export function BarcodeTiles() {
  const { data: b, error } = useAdminBarcodes()
  if (error) return <ErrorNote error={error} />
  if (!b) return null
  const offAsked = b.off + b.cache
  const byProvider = Object.entries(b.providers)
    .sort(([, x], [, y]) => y - x)
    .map(([p, n]) => `${providerName[p as BarcodeProvider] ?? p} ${n}`)
    .join(' · ')
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3">
      <Tile
        icon={ScanBarcode}
        label="Barcode hit rate"
        value={pct(b.found, b.lookups)}
        tone={b.lookups === 0 ? undefined : b.found / b.lookups >= 0.6 ? 'fresh' : 'soon'}
        detail={`${b.lookups} scans in 7 days · ${b.memory} known to the household`}
      />
      <Tile
        icon={ScanBarcode}
        label="Online lookups"
        value={String(b.offCalls24h)}
        tone={b.errors > 0 ? 'soon' : undefined}
        detail={`calls in 24 h · ${pct(b.cache, offAsked)} from cache · ${b.notFound} unknown, ${b.errors} errors (7 days)`}
      />
      <Tile
        icon={ScanBarcode}
        label="Cached codes"
        value={String(b.cached)}
        detail={
          byProvider ? `found in 7 days: ${byProvider}` : 'codes the online databases answered'
        }
      />
      <Tile
        icon={Vote}
        label="Voted codes"
        value={String(b.votedCodes)}
        tone={b.disputedCodes > 0 ? 'soon' : undefined}
        detail={`codes households linked · ${b.disputedCodes} disputed`}
      />
    </div>
  )
}

/**
 * Barcode votes: what each household linked a code to (one vote per household). Codes everyone
 * agrees on are candidates for defaults; disputed ones need a look.
 */
export function BarcodeVotes() {
  const { data, error } = useAdminBarcodeVotes()
  if (error) return <ErrorNote error={error} />
  if (!data) return null
  return (
    <Table aria-label="Barcode votes">
      <thead>
        <tr>
          <th>Code</th>
          <th>Households say</th>
          <th>Votes</th>
          <th>Online lookup</th>
          <th>Last vote</th>
        </tr>
      </thead>
      <tbody>
        {data.codes.length === 0 && (
          <tr>
            <td colSpan={5} className="text-ink-muted">
              No votes yet. Linking a scanned code to a product counts as a vote.
            </td>
          </tr>
        )}
        {data.codes.map((c) => {
          const top = c.answers[0]
          const agree = top ? top.votes / c.households : 0
          return (
            <tr key={c.code}>
              <td className="font-mono text-[12.5px] whitespace-nowrap">{c.display}</td>
              <td>
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                  {c.answers.map((a) => (
                    <li key={`${a.ingredientId ?? ''}|${a.name}`}>
                      <b>{a.name}</b>
                      {a.brand ? <span className="text-ink-muted"> · {a.brand}</span> : null}
                      {a.ingredientName ? (
                        <span className="text-ink-muted"> → {a.ingredientName}</span>
                      ) : null}
                      {c.answers.length > 1 ? (
                        <span className="tabular text-ink-muted"> ({a.votes})</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </td>
              <td className="whitespace-nowrap">
                <span className="tabular">{number.format(c.households)}</span>{' '}
                {c.answers.length > 1 ? (
                  <Badge tone="soon">disputed</Badge>
                ) : agree === 1 && c.households > 1 ? (
                  <Badge tone="fresh">agreed</Badge>
                ) : null}
              </td>
              <td className="max-w-[28ch] truncate text-ink-muted">
                {c.lookupStatus === 'found'
                  ? `${c.lookupName ?? ''}${c.provider ? ` (${providerName[c.provider]})` : ''}`
                  : c.lookupStatus === 'not_found'
                    ? 'Unknown'
                    : (c.lookupStatus ?? '—')}
              </td>
              <td className="whitespace-nowrap">{formatTime(c.lastVotedAt)}</td>
            </tr>
          )
        })}
      </tbody>
    </Table>
  )
}
