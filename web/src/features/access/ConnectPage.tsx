import { Copy } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Link } from 'react-router'
import { Page } from '../../app/Page'
import { Button, Segmented } from '../../ui'
import type { AccessOverview } from './api'
import { BackTo, Code, Column, CopyRows, card, copyText, note, WithAccess } from './parts'
import { deviceScript } from './script'

type Kind = 'app' | 'script'

/** Settings → Connected apps → Connect an app: what to do, and the addresses to give it. */
export function ConnectPage() {
  const [kind, setKind] = useState<Kind>('app')
  return (
    <Page
      title="Connect an app"
      actions={<BackTo to="/settings/apps" label="Back to Connected apps" />}
    >
      <Column>
        <Segmented<Kind>
          aria-label="What to connect"
          value={kind}
          onValueChange={setKind}
          options={[
            { value: 'app', label: 'An app' },
            { value: 'script', label: 'A script' },
          ]}
        />
        <WithAccess>
          {(o) => (kind === 'app' ? <ConnectApp overview={o} /> : <ConnectScript overview={o} />)}
        </WithAccess>
        <Button asChild variant="link" className="min-h-11">
          <Link to="/settings/apps/guide">API guide</Link>
        </Button>
      </Column>
    </Page>
  )
}

function Steps({ children }: { children: ReactNode }) {
  return <ol className={`${card} m-0 flex list-none flex-col gap-4 p-4`}>{children}</ol>
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[28px_minmax(0,1fr)] gap-2.5">
      <span
        aria-hidden
        className="grid size-[26px] place-items-center rounded-full bg-brand-soft text-[14px] font-bold text-brand"
      >
        {n}
      </span>
      <div className="flex flex-col gap-0.5">
        <b className="font-semibold">{title}</b>
        <span className={note}>{children}</span>
      </div>
    </li>
  )
}

function ConnectApp({ overview: o }: { overview: AccessOverview }) {
  return (
    <>
      <Steps>
        <Step n={1} title="Start in the other app">
          Choose to sign in with OAuth, and give it these if it asks.
        </Step>
        <Step n={2} title="Approve it in J ID">
          You’ll see exactly what it’s asking for.
        </Step>
        <Step n={3} title="It shows up here">
          Check when it was last used, or disconnect it.
        </Step>
      </Steps>
      <CopyRows
        rows={[
          { label: 'API address', value: o.resource },
          { label: 'Sign-in server', value: o.signInServer },
        ]}
      />
      <p className={`${note} px-1`}>Made your own app? An admin has to add it in J ID first.</p>
    </>
  )
}

function ConnectScript({ overview: o }: { overview: AccessOverview }) {
  if (!o.scriptClientId || !o.signInServer)
    return (
      <p className={note}>
        Scripts can’t sign in yet. An admin has to set that up first, in Admin → Connected apps.
      </p>
    )
  const s = deviceScript({
    signInServer: o.signInServer,
    resource: o.resource,
    clientId: o.scriptClientId,
  })
  return (
    <>
      <p className={note}>
        Your script asks J ID for a code, you approve it once in the browser, and it stays signed
        in.
      </p>
      <CopyRows
        rows={[
          { label: 'Client ID for scripts', value: o.scriptClientId },
          { label: 'Enter the code at', value: o.devicePage },
          { label: 'API address', value: o.resource },
          { label: 'Sign-in server', value: o.signInServer },
        ]}
      />
      <p className={`${note} px-1`}>Only enter a code that your own script just showed you.</p>
      <Button
        variant="secondary"
        className="md:self-start"
        onClick={() => void copyText('Script', s.whole)}
      >
        <Copy aria-hidden />
        Copy the whole script
      </Button>
      <Part title="1. Set it up" code={s.setup} label="Setup">
        A working example that shows your List. It needs curl and jq.
      </Part>
      <Part title="2. Sign in once" code={s.signIn} label="Sign-in">
        It shows a code, then asks every few seconds whether you approved it.
      </Part>
      <Part title="3. Renew and call the API" code={s.use} label="Renewal and call">
        An access token lasts an hour. Each renewal returns a new refresh token that must replace
        the old one; using an old one again ends the sign-in. So does not using it for about 30
        days.
      </Part>
    </>
  )
}

function Part({
  title,
  label,
  code,
  children,
}: {
  title: string
  label: string
  code: string
  children: ReactNode
}) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="t-heading m-0">{title}</h2>
      <p className={note}>{children}</p>
      <Code label={label}>{code}</Code>
    </section>
  )
}
