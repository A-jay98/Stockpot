import { ArrowLeft, Cloud, KeyRound, LogOut, Pencil, Plus, Trash2 } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/problem'
import { Page } from '../../app/Page'
import { Badge, Button, Field, Input, List, ListItem, Sheet, SheetContent, toast } from '../../ui'
import { useMe } from '../auth/session'
import { isCancelled, passkeysSupported } from '../auth/webauthn'
import {
  describeAgent,
  type Passkey,
  useAddPasskey,
  usePasskeys,
  useRemovePasskey,
  useRenamePasskey,
  useRevokeSession,
  useSessions,
  useUpdateDisplayName,
} from './profile-api'

const errorText = (e: unknown) =>
  e instanceof ApiError ? e.message : 'Could not reach the server. Check your connection and retry.'

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

const card = 'flex flex-col gap-3 rounded-lg bg-surface p-4 shadow-card'

function NameForm({ initial }: { initial: string }) {
  const [name, setName] = useState(initial)
  const save = useUpdateDisplayName()
  const trimmed = name.trim()
  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.mutate(trimmed, {
      // The form remounts with the saved name (keyed on it).
      onSuccess: () => toast({ title: 'Name saved', tone: 'success' }),
      onError: (err) =>
        toast({ title: 'Could not save', description: errorText(err), tone: 'error' }),
    })
  }
  return (
    <form aria-label="Name" className={card} onSubmit={submit}>
      <h2 className="t-title m-0">Name</h2>
      <Field label="Display name" hint="Shown to people in your household.">
        {(p) => (
          <Input {...p} value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
        )}
      </Field>
      <div>
        <Button type="submit" disabled={!trimmed || trimmed === initial || save.isPending}>
          Save
        </Button>
      </div>
    </form>
  )
}

function PasskeysCard() {
  const keys = usePasskeys()
  const add = useAddPasskey()
  const rename = useRenamePasskey()
  const remove = useRemovePasskey()
  const [editing, setEditing] = useState<Passkey | null>(null)
  const [editName, setEditName] = useState('')
  const [removing, setRemoving] = useState<Passkey | null>(null)
  const list = keys.data ?? []

  const addKey = () =>
    add.mutate(undefined, {
      onSuccess: () => toast({ title: 'Passkey added', tone: 'success' }),
      onError: (e) => {
        if (isCancelled(e)) return
        toast({ title: 'Could not add a passkey', description: errorText(e), tone: 'error' })
      },
    })

  return (
    <section aria-label="Passkeys" className={card}>
      <h2 className="t-title m-0">Passkeys</h2>
      <p className="t-body-sm m-0 text-ink-muted">
        Passkeys sign you in with your fingerprint, face or device PIN. Add one on each device you
        use, or one synced through your password manager.
      </p>
      {keys.isError && (
        <p role="alert" className="t-body-sm m-0 text-expired">
          {errorText(keys.error)}
        </p>
      )}
      {list.length > 0 && (
        <List className="shadow-none ring-1 ring-border">
          {list.map((k) => (
            <ListItem
              key={k.id}
              leading={k.synced ? <Cloud /> : <KeyRound />}
              title={k.name}
              subtitle={[
                `Added ${day(k.createdAt)}`,
                k.lastUsedAt ? `last used ${day(k.lastUsedAt)}` : 'never used',
                k.synced ? 'synced' : null,
              ]
                .filter(Boolean)
                .join(' · ')}
              trailing={
                <span className="flex gap-1">
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Rename ${k.name}`}
                    onClick={() => {
                      setEditing(k)
                      setEditName(k.name)
                    }}
                  >
                    <Pencil />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Remove ${k.name}`}
                    disabled={list.length <= 1}
                    title={list.length <= 1 ? "You can't remove your only passkey" : undefined}
                    onClick={() => setRemoving(k)}
                  >
                    <Trash2 />
                  </Button>
                </span>
              }
            />
          ))}
        </List>
      )}
      <div>
        <Button
          variant="secondary"
          onClick={addKey}
          disabled={!passkeysSupported() || add.isPending}
        >
          <Plus aria-hidden />
          Add a passkey
        </Button>
      </div>

      <Sheet open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        <SheetContent
          title="Rename passkey"
          footer={
            <Button
              block
              type="submit"
              form="rename-passkey"
              disabled={!editName.trim() || rename.isPending}
            >
              Save
            </Button>
          }
        >
          <form
            id="rename-passkey"
            onSubmit={(e) => {
              e.preventDefault()
              if (!editing || !editName.trim()) return
              rename.mutate(
                { id: editing.id, name: editName.trim() },
                {
                  onSuccess: () => setEditing(null),
                  onError: (err) =>
                    toast({
                      title: 'Could not rename',
                      description: errorText(err),
                      tone: 'error',
                    }),
                },
              )
            }}
          >
            <Input
              aria-label="Passkey name"
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              maxLength={80}
            />
          </form>
        </SheetContent>
      </Sheet>

      <Sheet open={removing !== null} onOpenChange={(o) => !o && setRemoving(null)}>
        <SheetContent
          title={`Remove ${removing?.name ?? 'passkey'}?`}
          description="You won't be able to sign in with it any more. Remove it from the device's password manager too."
          footer={
            <Button
              block
              variant="danger"
              disabled={remove.isPending}
              onClick={() => {
                if (!removing) return
                remove.mutate(removing.id, {
                  onSuccess: () => setRemoving(null),
                  onError: (e) =>
                    toast({ title: 'Could not remove', description: errorText(e), tone: 'error' }),
                })
              }}
            >
              Remove
            </Button>
          }
        >
          <span />
        </SheetContent>
      </Sheet>
    </section>
  )
}

function SessionsCard() {
  const sessions = useSessions()
  const revoke = useRevokeSession()
  const list = sessions.data ?? []
  if (list.length === 0 && !sessions.isError) return null
  return (
    <section aria-label="Signed-in devices" className={card}>
      <h2 className="t-title m-0">Signed-in devices</h2>
      {sessions.isError && (
        <p role="alert" className="t-body-sm m-0 text-expired">
          {errorText(sessions.error)}
        </p>
      )}
      <List className="shadow-none ring-1 ring-border">
        {list.map((s) => (
          <ListItem
            key={s.id}
            title={describeAgent(s.userAgent)}
            subtitle={`Last active ${day(s.lastSeenAt)}${s.ip ? ` · ${s.ip}` : ''}`}
            trailing={
              s.current ? (
                <Badge tone="fresh">This device</Badge>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={revoke.isPending}
                  onClick={() =>
                    revoke.mutate(s.id, {
                      onError: (e) =>
                        toast({
                          title: 'Could not sign out',
                          description: errorText(e),
                          tone: 'error',
                        }),
                    })
                  }
                >
                  <LogOut aria-hidden />
                  Sign out
                </Button>
              )
            }
          />
        ))}
      </List>
    </section>
  )
}

export function ProfilePage() {
  const me = useMe().data
  return (
    <Page
      title="Profile"
      actions={
        <Button asChild variant="secondary" size="icon" aria-label="Back to settings">
          <Link to="/settings">
            <ArrowLeft aria-hidden />
          </Link>
        </Button>
      }
    >
      {me && <NameForm key={me.user.displayName} initial={me.user.displayName} />}
      <PasskeysCard />
      <SessionsCard />
    </Page>
  )
}
