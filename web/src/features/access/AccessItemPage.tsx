import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { Page } from '../../app/Page'
import {
  Button,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
  Field,
  Input,
  Sheet,
  SheetContent,
  toast,
} from '../../ui'
import { useMe } from '../auth/session'
import { type Access, type AccessChange, errorText, useAccess, useChangeAccess } from './api'
import {
  BackTo,
  Choice,
  Column,
  card,
  choices,
  Heading,
  NotRecommended,
  note,
  ScopeList,
  WithAccess,
} from './parts'
import { day, isExpired, lastUsed } from './when'

/** Settings → Connected apps → one app or static key. */
export function AccessItemPage() {
  const { id } = useParams()
  const name = useAccess().data?.items.find((a) => a.id === id)?.name
  return (
    <Page
      title={name ?? 'Connected app'}
      actions={<BackTo to="/settings/apps" label="Back to Connected apps" />}
    >
      <Column>
        <WithAccess>
          {(o) => {
            const item = o.items.find((a) => a.id === id)
            if (!item)
              return (
                <p className={note}>
                  This app or key isn’t connected any more.{' '}
                  <Link to="/settings/apps">See Connected apps</Link>
                </p>
              )
            return item.kind === 'key' ? (
              <KeyDetail item={item} on={o.staticKeys} />
            ) : (
              <AppDetail item={item} />
            )
          }}
        </WithAccess>
      </Column>
    </Page>
  )
}

/** Runs one change, with a message when it worked or didn't. */
function useChange() {
  const change = useChangeAccess()
  return {
    pending: change.isPending,
    // The promise, not mutate's callbacks: a revoked key leaves the cache, and with it goes the
    // component that asked, which would drop the callbacks.
    run: (c: AccessChange, done: string, after?: () => void) =>
      void change.mutateAsync(c).then(
        () => {
          toast({ title: done, tone: 'success' })
          after?.()
        },
        (e) => toast({ title: 'That didn’t work', description: errorText(e), tone: 'error' }),
      ),
  }
}

function AppDetail({ item: a }: { item: Access }) {
  const { run, pending } = useChange()
  const [moving, setMoving] = useState(false)
  const [household, setHousehold] = useState(a.householdId)
  const households = (useMe().data?.households ?? []).filter((h) => !h.disabled)
  if (a.endedAt)
    return (
      <>
        <p className={`${note} -mt-2`}>Signed in with J ID</p>
        <section className="flex flex-col gap-1.5 rounded-lg bg-soon-bg p-4">
          <h2 className="t-heading m-0 text-soon">Disconnected</h2>
          <p className="t-body-sm m-0">
            Stockpot refuses this app, even if it’s still signed in to J ID.
            {!a.canAllow && ' An admin disconnected it, so only an admin can allow it again.'}
          </p>
        </section>
        {a.canAllow && (
          <Button
            variant="secondary"
            className="md:self-start"
            disabled={pending}
            onClick={() => run({ do: 'allow', id: a.id }, 'Allowed again')}
          >
            Allow again
          </Button>
        )}
      </>
    )
  return (
    <>
      <p className={`${note} -mt-2`}>Signed in with J ID</p>
      <div className="flex flex-col gap-2">
        <Heading>It can</Heading>
        <ScopeList scopes={a.scopes} />
      </div>
      <Facts>
        <NameFact item={a} />
        <Fact
          label="Household"
          action={
            (households.length > 1 || !a.householdId) && (
              <Button
                size="sm"
                variant="secondary"
                className="h-9"
                aria-label="Change household"
                onClick={() => {
                  setHousehold(a.householdId)
                  setMoving(true)
                }}
              >
                Change
              </Button>
            )
          }
        >
          {a.householdName ?? 'None. Pick one to let it work.'}
        </Fact>
        <Fact label="Last used">{lastUsed(a.lastUsedAt)}</Fact>
        <Fact label="Connected">{day(a.createdAt)}</Fact>
      </Facts>
      <EndButton
        action="Disconnect"
        title={`Disconnect ${a.name}?`}
        description="It stops working right away. To sign it out of J ID too, remove it under My apps there."
        disabled={pending}
        onConfirm={() => run({ do: 'end', id: a.id }, 'Disconnected')}
      />
      <Sheet open={moving} onOpenChange={setMoving}>
        <SheetContent
          title="Which household?"
          description={`${a.name} sees and changes only this one.`}
        >
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              const to = households.find((h) => h.householdId === household)
              if (to && !pending)
                run(
                  { do: 'update', id: a.id, householdId: to.householdId },
                  `Uses ${to.name} now`,
                  () => setMoving(false),
                )
            }}
          >
            <fieldset aria-label="Household" className={choices}>
              {households.map((h) => (
                <Choice
                  key={h.householdId}
                  type="radio"
                  name="household"
                  title={h.name}
                  checked={h.householdId === household}
                  onChange={() => setHousehold(h.householdId)}
                />
              ))}
            </fieldset>
            <Button type="submit" disabled={!household || pending}>
              Save
            </Button>
          </form>
        </SheetContent>
      </Sheet>
    </>
  )
}

function KeyDetail({ item: k, on }: { item: Access; on: boolean }) {
  const { run, pending } = useChange()
  const navigate = useNavigate()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const expired = isExpired(k)
  return (
    <>
      <p className={`${note} -mt-2`}>Static key</p>
      {(expired || !on) && (
        <p className="t-body-sm m-0 rounded-lg bg-soon-bg p-4">
          {expired
            ? 'This key has expired. Nothing can use it.'
            : 'An admin has turned static keys off, so this one doesn’t work now.'}
        </p>
      )}
      <div className="flex flex-col gap-2">
        <Heading>
          It can <NotRecommended />
        </Heading>
        <ScopeList scopes={k.scopes} />
      </div>
      <Facts>
        <NameFact item={k} />
        <Fact label="Household">{k.householdName ?? 'Gone, so this key can’t do anything'}</Fact>
        <Fact label={expired ? 'Expired' : 'Expires'}>{k.expiresAt && day(k.expiresAt)}</Fact>
        <Fact label="Last used">{lastUsed(k.lastUsedAt)}</Fact>
        <Fact label="Created">{day(k.createdAt)}</Fact>
      </Facts>
      <p className={`${note} px-1`}>
        To change what it can do, create a new key and revoke this one. If it can sign in,{' '}
        <Link to="/settings/apps/connect">connect it with J ID</Link> instead.
      </p>
      <EndButton
        action="Revoke key"
        title={`Revoke ${k.name}?`}
        description="Anything using this key stops working right away. You can’t undo this, but you can create a new key."
        disabled={pending}
        onConfirm={() =>
          run({ do: 'end', id: k.id }, 'Key revoked', () => {
            // Not when they went elsewhere while it was pending.
            if (mounted.current) void navigate('/settings/apps', { replace: true })
          })
        }
      />
    </>
  )
}

function Facts({ children }: { children: ReactNode }) {
  return (
    <dl className={cn(card, 'm-0 [&>div+div]:border-t [&>div+div]:border-border')}>{children}</dl>
  )
}

function Fact({
  label,
  action,
  children,
}: {
  label: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="flex min-h-12 items-center gap-3 px-4 py-2">
      <dt className="shrink-0 text-[15px] text-ink-muted">{label}</dt>
      <dd className="m-0 flex min-w-0 flex-1 items-center justify-end gap-2.5 text-right text-[15px] font-semibold">
        <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
        {action}
      </dd>
    </div>
  )
}

/** The name, with a sheet to change it. */
function NameFact({ item }: { item: Access }) {
  const { run, pending } = useChange()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState(item.name)
  const clean = name.trim()
  return (
    <Fact
      label="Name"
      action={
        <Button
          size="sm"
          variant="secondary"
          className="h-9"
          onClick={() => {
            setName(item.name)
            setOpen(true)
          }}
        >
          Rename
        </Button>
      }
    >
      {item.name}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent title="Rename">
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              if (clean && !pending)
                run({ do: 'update', id: item.id, name: clean }, 'Renamed', () => setOpen(false))
            }}
          >
            <Field
              label="Name"
              hint={
                item.kind === 'oauth'
                  ? 'Your household sees it on things this app adds. It’s also the suggested name when someone in your household connects the same app.'
                  : 'Your household sees it on things added with this key.'
              }
            >
              {(a11y) => (
                <Input
                  {...a11y}
                  maxLength={60}
                  autoComplete="off"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              )}
            </Field>
            <Button type="submit" disabled={!clean || pending}>
              Save
            </Button>
          </form>
        </SheetContent>
      </Sheet>
    </Fact>
  )
}

/** Disconnect or revoke, asked about first. */
function EndButton({
  action,
  title,
  description,
  disabled,
  onConfirm,
}: {
  action: string
  title: string
  description: string
  disabled: boolean
  onConfirm: () => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          className="text-expired hover:bg-expired-bg md:self-start"
          disabled={disabled}
        >
          {action}
        </Button>
      </DialogTrigger>
      <DialogContent title={title} description={description} className="[overflow-wrap:anywhere]">
        <div className="flex flex-col gap-2">
          <Button
            onClick={() => {
              setOpen(false)
              onConfirm()
            }}
          >
            {action}
          </Button>
          <DialogClose asChild>
            <Button variant="secondary">Keep it</Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  )
}
