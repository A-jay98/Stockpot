import { useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Copy, TriangleAlert } from 'lucide-react'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/problem'
import { Page } from '../../app/Page'
import { useHideTabs } from '../../app/shell-context'
import { useOnline } from '../../pwa/useOnline'
import { Button, Field, Input, Segmented } from '../../ui'
import { useMe } from '../auth/session'
import { accessKey, createKey, type Scope, useAccess } from './api'
import {
  BackTo,
  Choice,
  Column,
  choices,
  copyText,
  Heading,
  NotRecommended,
  note,
  WithAccess,
} from './parts'
import { allScopes, scopeText } from './scopes'

/**
 * Settings → Connected apps → Create a static key: the warning (every time), the form, then the
 * key, once. The key lives in this component's state and goes when the page does: never in the
 * query cache, the URL, storage or the offline database.
 */
export function NewKeyPage() {
  const [step, setStep] = useState<'warning' | 'form'>('warning')
  const [returned, setReturned] = useState(false)
  const [key, setKey] = useState<string>()
  // Nothing may take the key off the screen before it's copied, such as the connection dropping.
  if (key) return <ShownKey value={key} />
  return (
    <Page
      title={step === 'form' ? 'New static key' : 'Create a static key'}
      actions={
        step === 'form' ? (
          <Button
            variant="secondary"
            size="icon"
            aria-label="Back"
            onClick={() => {
              setStep('warning')
              setReturned(true)
            }}
          >
            <ArrowLeft aria-hidden />
          </Button>
        ) : (
          <BackTo to="/settings/apps" label="Back to Connected apps" />
        )
      }
    >
      <Column>
        {step === 'form' ? (
          <KeyForm onCreated={setKey} />
        ) : (
          <Warning returned={returned} onGo={() => setStep('form')} />
        )}
      </Column>
    </Page>
  )
}

/** Takes the focus when a step replaces the one before, so it isn't lost and gets read out. */
function useFocused<T extends HTMLElement>(on = true) {
  const ref = useRef<T>(null)
  useEffect(() => {
    if (on) ref.current?.focus()
  }, [on])
  return ref
}

function Warning({ onGo, returned }: { onGo: () => void; returned: boolean }) {
  const title = useFocused<HTMLHeadingElement>(returned)
  return (
    <>
      <section className="flex flex-col gap-2.5 rounded-lg bg-soon-bg p-4">
        <h2
          ref={title}
          tabIndex={-1}
          className="t-title m-0 flex outline-none items-center gap-2 text-[18px] text-soon"
        >
          <TriangleAlert aria-hidden className="size-5 shrink-0" />
          Static keys aren’t recommended
        </h2>
        <ul className="t-body-sm m-0 flex list-disc flex-col gap-1.5 pl-[18px]">
          <li>Anyone who copies the key can use it. There is no sign-in.</li>
          <li>
            It works until it expires or you revoke it. A J ID sign-in renews itself every hour
            instead.
          </li>
          <li>It’s easy to leave in a script, a screenshot or a shared Shortcut.</li>
        </ul>
      </section>
      <p className={note}>
        If the app can open a sign-in page or show you a code, connect it with J ID. Use a static
        key only when it can’t, as with a Siri Shortcut.
      </p>
      <Button asChild className="md:self-start">
        <Link to="/settings/apps/connect">Connect with J ID instead</Link>
      </Button>
      <WithAccess>
        {(o) =>
          o.staticKeys ? (
            <Button variant="secondary" className="md:self-start" onClick={onGo}>
              Create a static key anyway
            </Button>
          ) : (
            <p className={note}>An admin has turned static keys off.</p>
          )
        }
      </WithAccess>
    </>
  )
}

const lengths = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
]

function KeyForm({ onCreated }: { onCreated: (key: string) => void }) {
  const qc = useQueryClient()
  const intro = useFocused<HTMLParagraphElement>()
  const online = useOnline()
  const me = useMe().data
  const off = useAccess().data?.staticKeys === false
  const households = (me?.households ?? []).filter((h) => !h.disabled)
  const [name, setName] = useState('')
  const [scopes, setScopes] = useState<Scope[]>([])
  const [picked, setPicked] = useState<string>()
  const [days, setDays] = useState('90')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const household =
    households.find((h) => h.householdId === (picked ?? me?.activeHouseholdId)) ?? households[0]
  const filled = !!name.trim() && scopes.length > 0
  const ready = filled && !!household && online && !off && !busy

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!ready) return
    setBusy(true)
    setError(undefined)
    try {
      const made = await createKey({
        name: name.trim(),
        scopes,
        householdId: household.householdId,
        expiresInDays: Number(days),
      })
      onCreated(made.key)
    } catch (err) {
      // Without an answer nobody knows whether the key was made.
      setError(
        err instanceof ApiError
          ? err.message
          : 'No answer from the server. The key may have been created: check Connected apps and revoke it there before you try again.',
      )
      setBusy(false)
    } finally {
      void qc.invalidateQueries({ queryKey: accessKey })
    }
  }

  const missing = off
    ? 'An admin has turned static keys off.'
    : !online
      ? 'You’re offline. Creating a key needs a connection.'
      : !household
        ? 'You need a household first.'
        : !filled
          ? 'Name it and tick at least one thing.'
          : ''

  return (
    <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)}>
      <p
        ref={intro}
        tabIndex={-1}
        className={`${note} flex flex-wrap outline-none items-center gap-x-2 gap-y-1`}
      >
        <NotRecommended />
        <span>
          <Link to="/settings/apps/connect">Connect with J ID</Link> if it can sign in.
        </span>
      </p>
      <Field label="What is it for?">
        {(a11y) => (
          <Input
            {...a11y}
            maxLength={60}
            autoComplete="off"
            placeholder="Such as: kitchen button"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <div className="flex flex-col gap-2">
        <Heading>What can it do?</Heading>
        <fieldset aria-label="What can it do?" className={choices}>
          {allScopes.map((s) => (
            <Choice
              key={s}
              type="checkbox"
              name={s}
              title={scopeText[s].name}
              detail={scopeText[s].detail}
              checked={scopes.includes(s)}
              onChange={(on) => setScopes(on ? [...scopes, s] : scopes.filter((x) => x !== s))}
            />
          ))}
        </fieldset>
      </div>
      {households.length > 1 && (
        <div className="flex flex-col gap-2">
          <Heading>Household</Heading>
          <fieldset aria-label="Household" className={choices}>
            {households.map((h) => (
              <Choice
                key={h.householdId}
                type="radio"
                name="household"
                title={h.name}
                checked={h === household}
                onChange={() => setPicked(h.householdId)}
              />
            ))}
          </fieldset>
        </div>
      )}
      <div className="flex flex-col gap-2">
        <Heading>Expires after</Heading>
        <Segmented
          aria-label="Expires after"
          value={days}
          onValueChange={setDays}
          options={lengths}
        />
      </div>
      {error && (
        <p role="alert" className="t-body-sm m-0 text-expired">
          {error}
        </p>
      )}
      <Button type="submit" disabled={!ready}>
        {busy ? 'Creating…' : 'Create key'}
      </Button>
      <p role="status" className="m-0 min-h-5 text-center text-[13px] text-ink-muted">
        {missing}
      </p>
    </form>
  )
}

function ShownKey({ value }: { value: string }) {
  useHideTabs(true)
  const intro = useFocused<HTMLParagraphElement>()
  return (
    <Page title="Copy your key">
      <Column>
        <p ref={intro} tabIndex={-1} className={`${note} outline-none`}>
          This is the only time Stockpot shows it. If you lose it, create a new one.
        </p>
        <code
          data-testid="static-key"
          className="block rounded-md border-[1.5px] border-dashed border-brand bg-surface p-3.5 font-mono text-[14px] leading-[1.5] select-all [overflow-wrap:anywhere]"
        >
          {value}
        </code>
        <Button onClick={() => void copyText('Key', value)}>
          <Copy aria-hidden />
          Copy key
        </Button>
        <p className="t-body-sm m-0 rounded-lg bg-soon-bg p-4">
          Treat it like a password. If it ends up somewhere it shouldn’t, revoke it in Connected
          apps.
        </p>
        <p className={`${note} flex flex-wrap items-center gap-x-2 gap-y-1`}>
          <NotRecommended />
          <span>If this can sign in, J ID is safer.</span>
        </p>
        <Button asChild variant="secondary">
          <Link to="/settings/apps" replace>
            Done
          </Link>
        </Button>
      </Column>
    </Page>
  )
}
