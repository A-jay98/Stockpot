import { useQuery, useQueryClient } from '@tanstack/react-query'
import { LogIn, UserPlus } from 'lucide-react'
import { type FormEvent, useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { api, unwrap } from '../../api/client'
import { Button, Field, Input } from '../../ui'
import { AuthLayout, FormError } from './AuthLayout'
import { authErrorMessage } from './errors'
import { browser, goToSignIn, type Me, pendingInvite, setMe, useMe, useSignInInfo } from './session'

function decodeCode(raw: string) {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw // malformed escapes: let the server call it invalid
  }
}

/**
 * /invite#<code>: join a family (or start one, for a family invite). Signed out, it sends the
 * invitee to Pocket ID to sign in, or to sign up first with a one-use link, and remembers the
 * invite so they land back here signed in.
 */
export function InvitePage() {
  const { hash, search } = useLocation()
  // The code travels in the fragment so it never reaches a server log.
  const [code] = useState(
    () =>
      decodeCode(hash.replace(/^#/, '')) ||
      new URLSearchParams(search).get('code') ||
      pendingInvite.get() ||
      '',
  )
  const me = useMe()
  const signIn = useSignInInfo()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const info = useQuery({
    queryKey: ['invite', code],
    queryFn: () => unwrap(api.POST('/v1/invites/inspect', { body: { code } })),
    enabled: code !== '',
    retry: false,
  })
  const family = info.data?.kind === 'family'
  const [familyName, setFamilyName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  // A used or expired invite can't be finished later either.
  useEffect(() => {
    if (info.isError) pendingInvite.set(null)
  }, [info.isError])

  const forget = () => {
    pendingInvite.set(null)
    void navigate('/', { replace: true })
  }

  const join = async (e?: FormEvent) => {
    e?.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      const account: Me = await unwrap(
        api.POST('/v1/invites/join', { body: { code, ...(family ? { familyName } : {}) } }),
      )
      pendingInvite.set(null)
      // A newly active household: nothing cached still applies.
      qc.clear()
      setMe(qc, account)
      await navigate('/', { replace: true })
    } catch (err) {
      setError(authErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const haveAccount = () => {
    pendingInvite.set(code)
    goToSignIn('/invite')
  }

  const createAccount = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const link = await unwrap(api.POST('/v1/invites/signup', { body: { code } }))
      pendingInvite.set(code)
      browser.go(link.url)
    } catch (err) {
      setError(authErrorMessage(err))
      setBusy(false)
    }
  }

  if (!code || info.isError) {
    return (
      <AuthLayout title="Invite">
        <FormError
          message={
            info.error ? authErrorMessage(info.error) : 'This link is missing its invite code.'
          }
        />
        <Link to="/">Go to Stockpot</Link>
      </AuthLayout>
    )
  }
  if (!info.data || me.isPending) return <AuthLayout title="Invite">{null}</AuthLayout>

  const roleText = info.data.role === 'owner' ? 'as an owner' : 'as a member'
  const title = family ? 'Start your family' : `Join ${info.data.householdName}`
  const intro = family
    ? "You've been invited to start your own family on Stockpot: a shared List, Kitchen and recipes for your household."
    : `You've been invited to ${info.data.householdName} ${roleText}.`

  if (me.data?.user.status === 'active') {
    return (
      <AuthLayout title={title}>
        <p className="t-body m-0 text-ink-muted">{intro}</p>
        <form onSubmit={join} className="flex flex-col gap-4">
          {family && (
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
                  value={familyName}
                  onChange={(e) => setFamilyName(e.target.value)}
                />
              )}
            </Field>
          )}
          <Button type="submit" size="lg" block disabled={busy}>
            {family ? 'Create family' : `Join as ${me.data.user.displayName}`}
          </Button>
          <FormError message={error} />
        </form>
        <Button variant="ghost" onClick={forget}>
          Not now
        </Button>
      </AuthLayout>
    )
  }

  const canSignUp = signIn.data?.signupConfigured !== false
  return (
    <AuthLayout title={title}>
      <p className="t-body m-0 text-ink-muted">{intro}</p>
      <p className="t-body m-0">
        Stockpot accounts live in Pocket ID. Sign in there, or make an account with your passkey
        first; you come back here to finish.
      </p>
      <Button size="lg" block onClick={haveAccount} disabled={busy}>
        <LogIn aria-hidden />I have a Pocket ID account
      </Button>
      {canSignUp && (
        <>
          <Button size="lg" block variant="secondary" onClick={createAccount} disabled={busy}>
            <UserPlus aria-hidden />
            Create an account
          </Button>
          <p className="t-body-sm m-0 text-ink-muted">
            After signing up, Pocket ID shows your account page. Tap Stockpot there to come back, or
            open this invite link again.
          </p>
        </>
      )}
      <FormError message={error} />
    </AuthLayout>
  )
}
