import { Page } from '../../app/Page'
import { dispatch } from '../../offline/outbox'
import type { Store } from '../../offline/replica'
import { Button } from '../../ui'
import { useStores } from '../catalog/hooks'
import { addStore } from '../stores/addStore'
import { brandOf, logoBox } from '../stores/brands'
import { StoreBadge } from '../stores/StoreChip'
import { StoreNameInput } from '../stores/StoreNameInput'
import { ManageList } from './ManageList'

const logo = (id: string, action: 'accept' | 'reject' | 'retry') =>
  void dispatch('catalog.store.logo', { id, action })

/** Has a full logo built in, so the background search leaves it alone. */
const builtIn = (s: Store) => Boolean(brandOf(s.name)?.logo)

/** The line under a store: what the logo search is doing, and a way to undo or redo it. */
function LogoLine({ store: s }: { store: Store }) {
  if (builtIn(s)) return null
  const link = 'cursor-pointer border-0 bg-transparent p-0 text-[13px] font-semibold text-accent'
  switch (s.logoState) {
    case 'accepted':
      return (
        <span>
          Logo from {s.logoSource ?? 'the web'} ·{' '}
          <button type="button" className={link} onClick={() => logo(s.id, 'reject')}>
            Remove
          </button>
        </span>
      )
    case 'pending':
      return <span>Logo found: check it above</span>
    case 'rejected':
    case 'none':
      return (
        <button type="button" className={link} onClick={() => logo(s.id, 'retry')}>
          Look for a logo
        </button>
      )
    default:
      return <span>Looking for a logo…</span>
  }
}

/** A logo the background search found, waiting for a yes or no. */
function FoundLogo({ store: s }: { store: Store }) {
  if (!s.logoBlob) return null
  const box = logoBox(s.logoAspect ?? 1, 28, 44)
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span className="flex h-14 w-28 shrink-0 items-center justify-center rounded-md border border-border bg-white">
        <img
          src={`/api/v1/blobs/${s.logoBlob}`}
          alt={`Logo found for ${s.name}`}
          className="block max-h-11 max-w-24"
          style={box}
        />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-semibold">{s.name}</span>
        {s.logoSource && (
          <span className="truncate text-[13px] text-ink-muted">From {s.logoSource}</span>
        )}
      </span>
      <span className="flex shrink-0 gap-1.5">
        <Button size="sm" variant="secondary" onClick={() => logo(s.id, 'reject')}>
          Not it
        </Button>
        <Button size="sm" onClick={() => logo(s.id, 'accept')}>
          Use it
        </Button>
      </span>
    </li>
  )
}

export function StoresPage() {
  const stores = useStores()
  const pending = stores.filter((s) => s.logoState === 'pending' && s.logoBlob && !builtIn(s))
  const names = stores.map((s) => s.name)
  return (
    <Page title="Stores">
      {pending.length > 0 && (
        <section aria-label="Logos found" className="flex flex-col gap-2">
          <h2 className="t-label m-0 text-ink-muted">Is this the right logo?</h2>
          <ul className="m-0 list-none rounded-lg bg-surface p-0 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
            {pending.map((s) => (
              <FoundLogo key={s.id} store={s} />
            ))}
          </ul>
        </section>
      )}
      <ManageList
        noun="store"
        rows={stores.map((s) => ({
          id: s.id,
          name: s.name,
          leading: <StoreBadge store={s} size={26} labelled />,
          subtitle: <LogoLine store={s} />,
        }))}
        nameInput={({ value, onChange, add }) => (
          <StoreNameInput
            value={value}
            onChange={onChange}
            onPick={add}
            have={names}
            placeholder="Add a store"
          />
        )}
        onAdd={(name) => addStore(name, stores)}
        onRename={(id, name) => void dispatch('catalog.store.update', { id, name })}
        onDelete={(id) => void dispatch('catalog.store.delete', { id })}
      />
    </Page>
  )
}
