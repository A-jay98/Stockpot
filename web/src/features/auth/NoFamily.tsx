import { useQueryClient } from '@tanstack/react-query'
import { PauseCircle } from 'lucide-react'
import { type FormEvent, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { api, unwrap } from '../../api/client'
import { Button, Field, Input } from '../../ui'
import { AuthLayout, FormError } from './AuthLayout'
import { authErrorMessage } from './errors'
import { type Me, setMe, useSignOut } from './session'

/** The invite code in a pasted link (…/invite#<code>), or the paste itself. */
export function inviteCodeFrom(text: string) {
  const t = text.trim()
  const hash = t.indexOf('#')
  return hash >= 0 ? t.slice(hash + 1) : t
}

/**
 * Signed in, but no household to open. New people start a family or paste an invite link;
 * if an admin paused theirs, this says so.
 */
export function NoFamily({ me }: { me: Me }) {
  const signOut = useSignOut()
  const paused = me.households.some((h) => h.disabled)
  if (paused) {
    return (
      <AuthLayout title="Your family is paused">
        <div className="flex items-start gap-3 rounded-lg bg-surface p-4 shadow-card">
          <PauseCircle className="mt-0.5 size-5 shrink-0 text-soon" aria-hidden />
          <p className="t-body m-0">
            The admin paused it for now. Nothing is lost: your List, Kitchen and recipes come back
            when they turn it on again.
          </p>
        </div>
        {me.user.systemRole === 'admin' && <Link to="/admin">Open admin</Link>}
        <Button variant="secondary" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
          Sign out
        </Button>
      </AuthLayout>
    )
  }
  return (
    <AuthLayout title={`Welcome, ${me.user.displayName}`}>
      <p className="t-body m-0 text-ink-muted">
        Stockpot is shared by a family: one List, Kitchen and set of recipes. Start yours, or join
        one with an invite link.
      </p>
      <StartFamilyForm />
      <JoinWithLink />
      {me.user.systemRole === 'admin' && <Link to="/admin">Open admin</Link>}
      <Button variant="ghost" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
        Sign out
      </Button>
    </AuthLayout>
  )
}

function StartFamilyForm() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      const me = await unwrap(api.POST('/v1/households', { body: { name } }))
      qc.clear()
      setMe(qc, me)
      await navigate('/', { replace: true })
    } catch (err) {
      setError(authErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      aria-label="Start a family"
      onSubmit={submit}
      className="flex flex-col gap-3 rounded-lg bg-surface p-4 shadow-card"
    >
      <h2 className="t-title m-0">Start a family</h2>
      <Field
        label="Family name"
        hint="What your household is called. You can invite your people next."
      >
        {(p) => (
          <Input
            {...p}
            required
            maxLength={80}
            placeholder="e.g. The Parks"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
      </Field>
      <Button type="submit" disabled={busy || !name.trim()}>
        Start family
      </Button>
      <FormError message={error} />
    </form>
  )
}

function JoinWithLink() {
  const navigate = useNavigate()
  const [link, setLink] = useState('')
  const code = inviteCodeFrom(link)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (code) void navigate(`/invite#${encodeURIComponent(code)}`)
  }
  return (
    <form
      aria-label="Join a family"
      onSubmit={submit}
      className="flex flex-col gap-3 rounded-lg bg-surface p-4 shadow-card"
    >
      <h2 className="t-title m-0">Join a family</h2>
      <Field label="Invite link" hint="Paste the link someone sent you.">
        {(p) => <Input {...p} value={link} onChange={(e) => setLink(e.target.value)} />}
      </Field>
      <Button type="submit" variant="secondary" disabled={!code}>
        Open invite
      </Button>
    </form>
  )
}
