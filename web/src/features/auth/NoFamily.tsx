import { PauseCircle } from 'lucide-react'
import { Link } from 'react-router'
import { Button } from '../../ui'
import { AuthLayout } from './AuthLayout'
import { type Me, useSignOut } from './session'

/** Signed in, but no household to open: an admin paused theirs, or they have none yet. */
export function NoFamily({ me }: { me: Me }) {
  const signOut = useSignOut()
  const paused = me.households.some((h) => h.disabled)
  return (
    <AuthLayout title={paused ? 'Your family is paused' : 'No family yet'}>
      <div className="flex items-start gap-3 rounded-lg bg-surface p-4 shadow-card">
        <PauseCircle className="mt-0.5 size-5 shrink-0 text-soon" aria-hidden />
        <p className="t-body m-0">
          {paused
            ? 'The admin paused it for now. Nothing is lost: your List, Kitchen and recipes come back when they turn it on again.'
            : 'Ask someone to send you an invite link to their household, then open it here.'}
        </p>
      </div>
      {me.user.systemRole === 'admin' && <Link to="/admin">Open admin</Link>}
      <Button variant="secondary" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
        Sign out
      </Button>
    </AuthLayout>
  )
}
