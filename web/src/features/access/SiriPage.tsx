import { useQueryClient } from '@tanstack/react-query'
import { Check, Copy } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Page } from '../../app/Page'
import { useOnline } from '../../pwa/useOnline'
import { Badge, Button, cn, toast } from '../../ui'
import { useMe } from '../auth/session'
import { accessKey, createKey, createKeyError, useAccess } from './api'
import {
  BackTo,
  Column,
  card,
  copyLater,
  copyText,
  Heading,
  KeyText,
  note,
  Step,
  Steps,
  useFocused,
  WithAccess,
} from './parts'

/**
 * Settings → Connected apps → Add with Siri: make a key that can only add to the List, put it in
 * the Shortcut, talk. The key goes straight to the clipboard; only when the browser refuses is it
 * shown, and then it lives in this component like on the new key page.
 */
export function SiriPage() {
  const [key, setKey] = useState<string>()
  const shortcut = useAccess().data?.siriShortcutUrl
  return (
    <Page
      title="Add with Siri"
      actions={<BackTo to="/settings/apps" label="Back to Connected apps" />}
    >
      <Column>
        {/* Nothing may take a shown key off the screen, such as the connection dropping. */}
        {key && shortcut ? (
          <Setup shortcut={shortcut} shown={key} onRefused={setKey} />
        ) : (
          <WithAccess>
            {(o) =>
              !o.staticKeys ? (
                <p className={note}>
                  Siri needs a static key, and an admin has turned static keys off.
                </p>
              ) : !o.siriShortcutUrl ? (
                <p className={note}>
                  Siri isn’t set up yet. An admin has to add the Shortcut first, in Admin →
                  Connected apps.
                </p>
              ) : (
                <Setup shortcut={o.siriShortcutUrl} onRefused={setKey} />
              )
            }
          </WithAccess>
        )}
      </Column>
    </Page>
  )
}

function Setup({
  shortcut,
  shown,
  onRefused,
}: {
  shortcut: string
  shown?: string
  /** The key was made, but the browser wouldn't copy it. */
  onRefused: (key: string) => void
}) {
  return (
    <>
      <Steps>
        <Step
          n={1}
          title="Make Siri’s key"
          action={<MakeKey shown={shown} onRefused={onRefused} />}
        >
          It can only add to the List. It lasts a year.
        </Step>
        <Step
          n={2}
          title="Add the Shortcut"
          action={
            <Button asChild size="sm" variant="secondary">
              <a href={shortcut} target="_blank" rel="noreferrer">
                Open in Shortcuts
              </a>
            </Button>
          }
        >
          Shortcuts asks for the key when you add it. Paste it there. Then run it once by hand and
          allow it to connect to Stockpot.
        </Step>
        <Step n={3} title="Say “Hey Siri, Stockpot list”">
          Siri asks what to add, then tells you what went on.
        </Step>
      </Steps>
      <p className={`${note} px-1`}>
        Siri uses a static key because a Shortcut can’t stay signed in to J ID reliably. Don’t share
        the Shortcut after you’ve added your key.
      </p>
      <section aria-labelledby="siri-example" className="flex flex-col gap-2">
        <Heading id="siri-example">How it goes</Heading>
        <ol className={cn(card, 'm-0 flex list-none flex-col gap-2 p-4')}>
          <Line who="You">Hey Siri, Stockpot list</Line>
          <Line who="Siri">What should I add?</Line>
          <Line who="You">Milk, eggs and bread</Line>
          <Line who="Siri">Added eggs and bread. Milk was already on the list.</Line>
        </ol>
      </section>
    </>
  )
}

function Line({ who, children }: { who: 'You' | 'Siri'; children: string }) {
  return (
    <li
      className={cn(
        't-body-sm max-w-[85%] rounded-lg px-3 py-2',
        who === 'You' ? 'self-end bg-brand text-on-brand' : 'self-start bg-surface-2',
      )}
    >
      <span className="sr-only">{who}: </span>
      {children}
    </li>
  )
}

/** What came of the button, which is gone: takes its focus, so it gets read out. */
function Done({ children }: { children: ReactNode }) {
  return (
    <span ref={useFocused<HTMLSpanElement>()} tabIndex={-1} className="outline-none">
      {children}
    </span>
  )
}

function MakeKey({ shown, onRefused }: { shown?: string; onRefused: (key: string) => void }) {
  const qc = useQueryClient()
  const online = useOnline()
  const me = useMe().data
  const households = (me?.households ?? []).filter((h) => !h.disabled)
  const household = households.find((h) => h.householdId === me?.activeHouseholdId) ?? households[0]
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  // No await before copyLater: Safari wants the copy to start in the tap itself.
  const make = async () => {
    if (!household) return
    setBusy(true)
    setError(undefined)
    const made = createKey({
      name: 'Siri',
      scopes: ['list:add'],
      householdId: household.householdId,
      expiresInDays: 365,
    }).then((r) => r.key)
    const copying = copyLater(made)
    try {
      const key = await made
      if (await copying) {
        setCopied(true)
        toast({ title: 'Key copied. It won’t be shown again.', tone: 'success' })
      } else onRefused(key)
    } catch (e) {
      setError(createKeyError(e))
    } finally {
      setBusy(false)
      void qc.invalidateQueries({ queryKey: accessKey })
    }
  }

  if (shown)
    return (
      <>
        <KeyText>{shown}</KeyText>
        <Done>
          <span className={note}>Copy it now. Stockpot won’t show it again.</span>
        </Done>
        <Button size="sm" onClick={() => void copyText('Key', shown)}>
          <Copy aria-hidden />
          Copy key
        </Button>
      </>
    )
  return (
    <div className="flex flex-col items-start gap-2">
      {copied ? (
        <Done>
          <Badge tone="fresh">
            <Check aria-hidden className="size-3.5" />
            Key copied
          </Badge>
        </Done>
      ) : (
        <Button size="sm" disabled={busy || !online || !household} onClick={() => void make()}>
          {busy ? 'Making…' : 'Make and copy key'}
        </Button>
      )}
      {!household && <span className={note}>You need a household first.</span>}
      {error && (
        <span role="alert" className="t-body-sm text-expired">
          {error}
        </span>
      )}
    </div>
  )
}
