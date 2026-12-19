import { LogIn } from 'lucide-react'
import { useSearchParams } from 'react-router'
import { Button } from '../../ui'
import { AuthLayout, FormError } from './AuthLayout'
import { signInErrorMessage } from './errors'
import { loginURL, useSignInInfo } from './session'

/** Sign-in with Pocket ID; also the target of the API client's 401 redirect. */
export function LoginPage() {
  const [params] = useSearchParams()
  const info = useSignInInfo()
  const notConfigured = info.data?.configured === false
  const error = notConfigured ? 'signin_not_configured' : params.get('error')

  return (
    <AuthLayout title="Sign in">
      <p className="t-body m-0 text-ink-muted">
        Stockpot uses Pocket ID: sign in there with your passkey, then you're back here.
      </p>
      <FormError message={signInErrorMessage(error)} />
      {notConfigured ? (
        <Button size="lg" block disabled>
          <LogIn aria-hidden />
          Sign in with Pocket ID
        </Button>
      ) : (
        <Button size="lg" block asChild>
          <a href={loginURL(params.get('next'))}>
            <LogIn aria-hidden />
            Sign in with Pocket ID
          </a>
        </Button>
      )}
      <p className="t-body-sm m-0 text-ink-muted">
        New here? Ask someone in a Stockpot family for an invite link.
      </p>
    </AuthLayout>
  )
}
