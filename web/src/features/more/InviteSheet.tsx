import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy, Share } from 'lucide-react'
import { useState } from 'react'
import { api, unwrap } from '../../api/client'
import { Button, Field, Input, Sheet, SheetContent, toast } from '../../ui'
import { useMe } from '../auth/session'
import { useMembers } from '../household/members'
import { Tip } from '../onboarding'

/**
 * Seats a household has left for owners' invites: household.max_people minus people and
 * pending invites (the server counts the same way). Admins aren't capped.
 */
export function useSeats(householdId: string) {
  const me = useMe().data
  const members = useMembers()
  const invites = useQuery({
    queryKey: ['invites', householdId],
    queryFn: () => unwrap(api.GET('/v1/invites', { params: { query: { householdId } } })),
  })
  const pending = (invites.data ?? []).filter((i) => i.status === 'pending').length
  const max = me?.maxPeople ?? 0
  const used = members.length + pending
  return {
    max,
    people: members.length,
    pending,
    left: Math.max(0, max - used),
    capped: me?.user.systemRole !== 'admin',
    known: invites.isSuccess && members.length > 0,
  }
}

/** More → Invite someone: a one-time link to join this household as a member. */
export function InviteSheet({
  open,
  onClose,
  householdId,
  householdName,
}: {
  open: boolean
  onClose: () => void
  householdId: string
  householdName: string
}) {
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      {open && <Body householdId={householdId} householdName={householdName} />}
    </Sheet>
  )
}

function Body({ householdId, householdName }: { householdId: string; householdName: string }) {
  const [note, setNote] = useState('')
  const [copied, setCopied] = useState(false)
  const seats = useSeats(householdId)
  const qc = useQueryClient()
  const full = seats.known && seats.capped && seats.left === 0
  const create = useMutation({
    mutationFn: () =>
      unwrap(
        api.POST('/v1/invites', {
          body: { householdId, role: 'member', ...(note.trim() ? { note: note.trim() } : {}) },
        }),
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['invites', householdId] }),
    onError: (e) =>
      toast({ title: 'Could not create the invite', description: e.message, tone: 'error' }),
  })
  const url = create.data?.url
  if (url) {
    const share = typeof navigator.share === 'function'
    return (
      <SheetContent
        title="Invite ready"
        description="Send this link now. It is shown only once and works for one person."
      >
        <Field label="Invite link">
          {(a11y) => <Input {...a11y} readOnly value={url} onFocus={(e) => e.target.select()} />}
        </Field>
        <div className="flex gap-2">
          {share && (
            <Button
              className="flex-1"
              onClick={() =>
                void navigator
                  .share({ title: `Join ${householdName} on Stockpot`, url })
                  .catch(() => {})
              }
            >
              <Share aria-hidden />
              Share link
            </Button>
          )}
          <Button
            className="flex-1"
            variant={share ? 'secondary' : 'primary'}
            onClick={() => {
              const failed = () =>
                toast({ title: 'Copy failed; select the link and copy it', tone: 'error' })
              // No clipboard outside secure contexts and in some webviews.
              if (!navigator.clipboard) return failed()
              navigator.clipboard.writeText(url).then(() => setCopied(true), failed)
            }}
          >
            {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
            {copied ? 'Copied' : 'Copy link'}
          </Button>
        </div>
      </SheetContent>
    )
  }
  return (
    <SheetContent
      title="Invite someone"
      description={`They join ${householdName} and share its List, Kitchen and recipes.`}
      footer={
        <Button block disabled={create.isPending || full} onClick={() => create.mutate()}>
          {create.isPending ? 'Creating…' : 'Create invite link'}
        </Button>
      }
    >
      <Tip id="tip.invite.seats" />
      {seats.known && seats.capped && (
        <p className="t-body-sm m-0 text-ink-muted" data-testid="invite-seats">
          {seats.people} of {seats.max} people
          {seats.pending > 0 ? `, ${seats.pending} invited` : ''}.{' '}
          {full
            ? 'Your family is full. Revoke a pending invite or ask the admin for more room.'
            : `Room for ${seats.left} more.`}
        </p>
      )}
      <Field label="Who is it for?" hint="Optional. Helps you tell invites apart.">
        {(a11y) => (
          <Input {...a11y} maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
        )}
      </Field>
    </SheetContent>
  )
}
