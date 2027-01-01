/** "2 Jan 2027", in the device's language. */
export const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()

/** When an app or key was last used: "5 minutes ago", "Today, 8:14", "Yesterday", a date. */
export function lastUsed(iso: string | undefined, now = new Date()): string {
  if (!iso) return 'Not yet'
  const at = new Date(iso)
  const mins = Math.floor((now.getTime() - at.getTime()) / 60_000)
  // The server notes use once a minute, so "just now" covers the last two.
  if (mins < 2) return 'Just now'
  if (mins < 60) return `${mins} minutes ago`
  const days = Math.round((midnight(now) - midnight(at)) / 86_400_000)
  if (days <= 0)
    return `Today, ${at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
  return days === 1 ? 'Yesterday' : day(iso)
}

/** The household it was for is gone, or the person left it: the server refuses it. */
export const isHomeless = (a: { householdId?: string }) => !a.householdId

export const isExpired = (a: { expiresAt?: string }, now = new Date()) =>
  !!a.expiresAt && new Date(a.expiresAt) <= now
