import { KeyRound, Monitor, Terminal } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { type Access, type AccessOverview, errorText } from '../features/access/api'
import { CopyRows, NotRecommended, ScopeList } from '../features/access/parts'
import { allScopes } from '../features/access/scopes'
import { day, isExpired, isHomeless, lastUsed } from '../features/access/when'
import {
  Badge,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  List,
  ListItem,
  Switch,
  toast,
} from '../ui'
import { useAccessSwitch, useAdminAccess, useAdminChangeAccess } from './access-api'
import { type Setting, useSettings } from './api'
import { SettingEditor } from './SettingsPage'
import { Confirm } from './UsersPage'
import { AdminPage, ErrorNote } from './ui'

const heading = 't-label m-0 text-ink-muted'

/** Why something works or doesn't, in one word. */
function status(
  a: Access,
  o: AccessOverview,
): 'On' | 'Off' | 'Disconnected' | 'Expired' | 'No household' {
  if (a.endedAt) return 'Disconnected'
  if (isExpired(a)) return 'Expired'
  if (isHomeless(a)) return 'No household'
  return o.publicApi && (a.kind === 'oauth' || o.staticKeys) ? 'On' : 'Off'
}

/** "2 work now", so an admin sees what the switch stops. */
const workNow = (n: number) => `${n === 0 ? 'None' : n} ${n === 1 ? 'works' : 'work'} now`

/** Admin → Connected apps: the public API's switches, everyone's apps and keys, and its setup. */
export function ApiPage() {
  const { data, error } = useAdminAccess()
  return (
    <AdminPage
      title="Connected apps"
      intro="Apps, scripts and keys that use the List and the Kitchen through the public API."
    >
      {error && <ErrorNote error={error} />}
      {data && (
        <>
          <Switches overview={data} />
          <Everyone overview={data} />
          <Setup overview={data} />
        </>
      )}
    </AdminPage>
  )
}

function Switches({ overview: o }: { overview: AccessOverview }) {
  const [asking, setAsking] = useState<'publicApi' | 'staticKeys'>()
  const save = useAccessSwitch()
  const working = o.items.filter((a) => status(a, o) === 'On')
  const keys = working.filter((a) => a.kind === 'key')
  const set = (name: 'publicApi' | 'staticKeys', on: boolean) =>
    save.mutate(
      { name, on },
      {
        onError: (e) =>
          toast({ title: 'Switch not changed', description: errorText(e), tone: 'error' }),
      },
    )
  // On takes effect at once; off stops things, so it asks.
  const flip = (name: 'publicApi' | 'staticKeys') => (on: boolean) =>
    on ? set(name, true) : setAsking(name)
  const ask =
    asking === 'publicApi'
      ? {
          title: 'Turn the public API off?',
          description: `Every app and key stops right away. ${workNow(working.length)}. Connected apps disappears from Settings. Nothing is deleted, so turning it on again lets them back in.`,
        }
      : {
          title: 'Turn static keys off?',
          description: `Every static key stops right away. ${workNow(keys.length)}. Nobody can create one, and Siri stops working. Apps that signed in with J ID keep working. Turning it on again lets the keys back in.`,
        }
  return (
    <>
      <List aria-label="Switches">
        <ListItem
          title={<label htmlFor="public-api">Public API</label>}
          subtitle="Off stops every app and key"
          trailing={
            <Switch
              id="public-api"
              checked={o.publicApi}
              disabled={save.isPending}
              onCheckedChange={flip('publicApi')}
            />
          }
        />
        <ListItem
          title={
            <span className="flex flex-wrap items-center gap-2">
              <label htmlFor="static-keys">Static keys</label>
              <NotRecommended />
            </span>
          }
          subtitle={
            o.staticKeys
              ? 'Everyone can create their own. Signing in with J ID is safer.'
              : 'All stopped. Turn on to let them work again. Signing in with J ID is safer.'
          }
          trailing={
            <Switch
              id="static-keys"
              checked={o.staticKeys}
              disabled={save.isPending}
              onCheckedChange={flip('staticKeys')}
            />
          }
        />
      </List>
      <Dialog open={!!asking} onOpenChange={(open) => !open && setAsking(undefined)}>
        {asking && (
          <DialogContent title={ask.title} description={ask.description}>
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button variant="ghost">Cancel</Button>
              </DialogClose>
              <Button
                variant="danger"
                onClick={() => {
                  set(asking, false)
                  setAsking(undefined)
                }}
              >
                Turn off
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  )
}

function Everyone({ overview: o }: { overview: AccessOverview }) {
  const [openId, setOpenId] = useState<string>()
  const current = o.items.find((a) => a.id === openId)
  return (
    <section aria-labelledby="everyone" className="flex flex-col gap-2">
      <h2 id="everyone" className={heading}>
        Everyone’s apps and keys
      </h2>
      {o.items.length === 0 ? (
        <p className="t-body-sm m-0 text-ink-muted">Nothing is connected yet.</p>
      ) : (
        <List aria-labelledby="everyone">
          {o.items.map((a) => {
            const s = status(a, o)
            return (
              <ListItem
                key={a.id}
                asChild
                leading={
                  a.kind === 'key' ? (
                    <KeyRound />
                  ) : a.clientId === o.scriptClientId ? (
                    <Terminal />
                  ) : (
                    <Monitor />
                  )
                }
                title={a.name}
                subtitle={`${a.userName} · ${a.kind === 'key' ? 'static key' : 'J ID'} · ${a.lastUsedAt ? lastUsed(a.lastUsedAt) : 'not used yet'}`}
                trailing={<Badge tone={s === 'On' ? 'fresh' : 'neutral'}>{s}</Badge>}
              >
                <button type="button" onClick={() => setOpenId(a.id)} />
              </ListItem>
            )
          })}
        </List>
      )}
      <p className="t-body-sm m-0 text-ink-muted">
        Admins can disconnect or revoke any of these. They can’t see a key.
      </p>
      <Dialog open={!!current} onOpenChange={(open) => !open && setOpenId(undefined)}>
        {current && (
          <Detail
            item={current}
            onDone={() => setOpenId((id) => (id === current.id ? undefined : id))}
          />
        )}
      </Dialog>
    </section>
  )
}

function Detail({ item: a, onDone }: { item: Access; onDone: () => void }) {
  const change = useAdminChangeAccess()
  const key = a.kind === 'key'
  const run = (allow: boolean, done: string) =>
    // Not mutate's callbacks: a revoked key leaves the list, and this dialog with it.
    void change.mutateAsync({ id: a.id, allow }).then(
      () => {
        toast({ title: done, tone: 'success' })
        onDone()
      },
      (e) => toast({ title: 'That didn’t work', description: errorText(e), tone: 'error' }),
    )
  return (
    <DialogContent
      title={a.name}
      description={key ? 'Static key' : 'Signed in with J ID'}
      className="[overflow-wrap:anywhere]"
    >
      {key && (
        <p className="t-body-sm m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-muted">
          <NotRecommended />
          <span>Signing in with J ID is safer.</span>
        </p>
      )}
      <ScopeList scopes={a.scopes} />
      <dl className="t-body-sm m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
        <Row label="Person">{a.userName}</Row>
        <Row label="Household">{a.householdName ?? 'None'}</Row>
        <Row label="Last used">{lastUsed(a.lastUsedAt)}</Row>
        <Row label={key ? 'Created' : 'Connected'}>{day(a.createdAt)}</Row>
        {a.expiresAt && <Row label="Expires">{day(a.expiresAt)}</Row>}
        {a.endedAt && <Row label="Disconnected">{day(a.endedAt)}</Row>}
        {a.clientId && (
          <Row label="Client ID">
            <code className="font-mono text-[12.5px]">{a.clientId}</code>
          </Row>
        )}
      </dl>
      <div className="flex justify-end">
        {a.endedAt ? (
          a.canAllow && (
            <Button
              variant="secondary"
              disabled={change.isPending}
              onClick={() => run(true, 'Allowed again')}
            >
              Allow again
            </Button>
          )
        ) : (
          <Confirm
            title={key ? `Revoke ${a.name}?` : `Disconnect ${a.name}?`}
            description={
              key
                ? 'Anything using this key stops working right away. This can’t be undone.'
                : `It stops working right away for ${a.userName}. Only an admin can allow it again.`
            }
            confirm={key ? 'Revoke key' : 'Disconnect'}
            onConfirm={() => run(false, key ? 'Key revoked' : 'Disconnected')}
          >
            <Button variant="danger" disabled={change.isPending}>
              {key ? 'Revoke key' : 'Disconnect'}
            </Button>
          </Confirm>
        )}
      </div>
    </DialogContent>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-ink-muted">{label}</dt>
      <dd className="m-0 font-semibold">{children}</dd>
    </>
  )
}

const isApiSetting = (s: Setting) => s.key.startsWith('api.')

function Setup({ overview: o }: { overview: AccessOverview }) {
  const settings = useSettings()
  return (
    <section aria-labelledby="api-setup" className="flex flex-col gap-2">
      <h2 id="api-setup" className={heading}>
        Setup
      </h2>
      <p className="t-body-sm m-0 text-ink-muted">
        In J ID, add Stockpot as an API with this resource URI and the permissions{' '}
        {allScopes.join(', ')}. Then give each app access to it there. Scripts share one public app
        with device code sign-in: paste its client ID below.
      </p>
      <CopyRows
        rows={[
          { label: 'Resource URI', value: o.resource },
          { label: 'Sign-in server', value: o.signInServer },
        ]}
      />
      <ul className="m-0 list-none rounded-lg bg-surface p-0 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
        {settings.error && (
          <li className="px-4 py-3.5">
            <ErrorNote error={settings.error} />
          </li>
        )}
        {(settings.data?.items ?? []).filter(isApiSetting).map((s) => (
          <SettingEditor key={s.key} setting={s} />
        ))}
      </ul>
    </section>
  )
}
