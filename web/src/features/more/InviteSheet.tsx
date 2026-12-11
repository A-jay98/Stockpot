import { useMutation } from '@tanstack/react-query'
import { Check, Copy, Share } from 'lucide-react'
import { useState } from 'react'
import { api, unwrap } from '../../api/client'
import { Button, Field, Input, Sheet, SheetContent, toast } from '../../ui'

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
  const create = useMutation({
    mutationFn: () =>
      unwrap(
        api.POST('/v1/invites', {
          body: { householdId, role: 'member', ...(note.trim() ? { note: note.trim() } : {}) },
        }),
      ),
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
        <Button block disabled={create.isPending} onClick={() => create.mutate()}>
          {create.isPending ? 'Creating…' : 'Create invite link'}
        </Button>
      }
    >
      <Field label="Who is it for?" hint="Optional. Helps you tell invites apart.">
        {(a11y) => (
          <Input {...a11y} maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
        )}
      </Field>
    </SheetContent>
  )
}
