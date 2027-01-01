import { KeyRound, Mic, Monitor, Plug, Terminal } from 'lucide-react'
import { Link } from 'react-router'
import { Page } from '../../app/Page'
import { Badge, Button, List, ListItem } from '../../ui'
import { Tip } from '../onboarding'
import type { Access, AccessOverview } from './api'
import { BackTo, Column, Heading, NotRecommended, note, WithAccess } from './parts'
import { brief } from './scopes'
import { day, isExpired, isHomeless, lastUsed } from './when'

/** Settings → Connected apps: what can use Stockpot as this person. */
export function AppsPage() {
  return (
    <Page title="Connected apps" actions={<BackTo to="/settings" label="Back to settings" />}>
      <Column>
        <Tip id="tip.apps.connect" />
        <p className={note}>These can use Stockpot as you. Each one does only what you allowed.</p>
        <WithAccess>{(o) => <Apps overview={o} />}</WithAccess>
      </Column>
    </Page>
  )
}

function Apps({ overview: o }: { overview: AccessOverview }) {
  const apps = o.items.filter((a) => a.kind === 'oauth')
  const keys = o.items.filter((a) => a.kind === 'key')
  return (
    <>
      <section aria-labelledby="apps-jid" className="flex flex-col gap-2">
        <Heading id="apps-jid">Signed in with J ID</Heading>
        {apps.length === 0 ? (
          <p className={`${note} px-1`}>Nothing yet. An app shows up here once you approve it.</p>
        ) : (
          <List aria-labelledby="apps-jid">
            {apps.map((a) => (
              <AppRow key={a.id} app={a} script={a.clientId === o.scriptClientId} />
            ))}
          </List>
        )}
      </section>
      <Button asChild className="md:self-start">
        <Link to="/settings/apps/connect">
          <Plug aria-hidden />
          Connect an app
        </Link>
      </Button>
      {o.staticKeys && o.siriShortcutUrl && (
        <List aria-label="Siri">
          <ListItem
            asChild
            leading={<Mic />}
            title="Add with Siri"
            subtitle="Say what to buy, hands-free"
          >
            <Link to="/settings/apps/siri" />
          </ListItem>
        </List>
      )}

      <section aria-labelledby="apps-keys" className="mt-3 flex flex-col gap-2">
        <Heading id="apps-keys">
          Static keys <NotRecommended />
        </Heading>
        <p className={`${note} px-1`}>
          For things that can’t sign in with J ID. Anyone who has the key can use it.
        </p>
        {keys.length > 0 && (
          <List aria-labelledby="apps-keys">
            {keys.map((k) => (
              <KeyRow key={k.id} item={k} on={o.staticKeys} />
            ))}
          </List>
        )}
        {o.staticKeys ? (
          <Button asChild variant="secondary" className="mt-1 md:self-start">
            <Link to="/settings/apps/new-key">Create a static key</Link>
          </Button>
        ) : (
          <p className={`${note} px-1`}>An admin has turned static keys off.</p>
        )}
      </section>
      <Button asChild variant="link" className="min-h-11">
        <Link to="/settings/apps/guide">API guide</Link>
      </Button>
    </>
  )
}

function AppRow({ app: a, script }: { app: Access; script: boolean }) {
  return (
    <ListItem
      asChild
      leading={script ? <Terminal /> : <Monitor />}
      title={a.name}
      subtitle={
        a.endedAt
          ? 'Disconnected'
          : isHomeless(a)
            ? 'Needs a household'
            : `${brief(a.scopes)} · ${lastUsed(a.lastUsedAt)}`
      }
      trailing={(a.endedAt || isHomeless(a)) && <Badge>Off</Badge>}
    >
      <Link to={`/settings/apps/${a.id}`} />
    </ListItem>
  )
}

function KeyRow({ item: k, on }: { item: Access; on: boolean }) {
  const expired = isExpired(k)
  const until = k.expiresAt ? day(k.expiresAt) : ''
  return (
    <ListItem
      asChild
      leading={<KeyRound />}
      title={k.name}
      subtitle={
        expired
          ? `Expired ${until}`
          : !on
            ? 'Stopped by an admin'
            : isHomeless(k)
              ? 'Its household is gone'
              : `${brief(k.scopes)} · until ${until}`
      }
      trailing={(expired || !on || isHomeless(k)) && <Badge>Off</Badge>}
    >
      <Link to={`/settings/apps/${k.id}`} />
    </ListItem>
  )
}
