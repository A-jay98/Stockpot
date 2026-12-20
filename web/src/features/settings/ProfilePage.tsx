import { ArrowLeft, ExternalLink, LogOut } from 'lucide-react'
import { Link } from 'react-router'
import { ApiError } from '../../api/problem'
import { Page } from '../../app/Page'
import { Badge, Button, List, ListItem, toast } from '../../ui'
import { useMe, useSignInInfo } from '../auth/session'
import { describeAgent, useRevokeSession, useSessions } from './profile-api'

const errorText = (e: unknown) =>
  e instanceof ApiError ? e.message : 'Could not reach the server. Check your connection and retry.'

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

const card = 'flex flex-col gap-3 rounded-lg bg-surface p-4 shadow-card'

function AccountCard({ name }: { name: string }) {
  const accountUrl = useSignInInfo().data?.accountUrl
  return (
    <section aria-label="Account" className={card}>
      <h2 className="t-title m-0">{name}</h2>
      <p className="t-body-sm m-0 text-ink-muted">
        Your name and passkeys live in Pocket ID. Change them there; Stockpot picks up your name the
        next time you sign in.
      </p>
      {accountUrl && (
        <div>
          <Button asChild variant="secondary">
            <a href={accountUrl} target="_blank" rel="noreferrer">
              <ExternalLink aria-hidden />
              Open Pocket ID
            </a>
          </Button>
        </div>
      )}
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
      {me && <AccountCard name={me.user.displayName} />}
      <SessionsCard />
    </Page>
  )
}
