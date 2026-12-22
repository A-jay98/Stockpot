import { ApiError } from '../../api/problem'

/** A message for a failed request on the signed-out and welcome screens. */
export function authErrorMessage(e: unknown): string | undefined {
  if (e instanceof ApiError) return e.message
  if (e instanceof Error) return e.message
  return 'Something went wrong. Try again.'
}

/** What /login says for the `error` the sign-in redirect came back with. */
export const signInErrors: Record<string, string> = {
  not_in_group:
    "Your Pocket ID account doesn't have access to Stockpot yet. Ask your Stockpot admin to add you to Stockpot in Pocket ID.",
  access_denied:
    "Pocket ID didn't let you in. If you cancelled, try again. Otherwise ask your Stockpot admin to add you to Stockpot in Pocket ID.",
  account_disabled: 'This account is disabled. Ask your Stockpot admin to turn it back on.',
  ceremony_expired:
    'That sign-in took too long, was already used or started in another browser. Try again.',
  signin_rejected: "That sign-in wasn't accepted. Try again.",
  idp_unavailable: "Pocket ID can't be reached right now. Try again in a minute.",
  signin_not_configured: "Sign-in isn't set up on this server yet.",
}

export function signInErrorMessage(code: string | null): string | undefined {
  if (!code) return undefined
  return signInErrors[code] ?? 'Signing in failed. Try again.'
}
