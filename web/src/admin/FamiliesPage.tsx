import { Pause, Play, Plus } from 'lucide-react'
import { useState } from 'react'
import { ApiError } from '../api/problem'
import { useMe } from '../features/auth/session'
import { Badge, Button, Dialog, toast } from '../ui'
import { Confirm, CreateInvite } from './UsersPage'
import { AdminPage, ErrorNote, formatTime, Table } from './ui'
import { type AdminFamily, useFamilies, useUpdateFamily } from './users-api'

const errorText = (e: unknown) =>
  e instanceof ApiError ? e.message : 'Could not reach the server. Check your connection and retry.'

/** Admin → Families: every household, its people, activity and size; pause or resume one. */
export function FamiliesPage() {
  const families = useFamilies()
  const me = useMe().data
  const [inviting, setInviting] = useState(false)
  const rows = families.data ?? []
  const active = rows.filter((f) => !f.disabled).length

  return (
    <AdminPage
      title="Families"
      intro={`Each family shares its own List, Kitchen and recipes. Owners can invite up to ${me?.maxPeople ?? 5} people, themselves included (Settings, household.max_people).`}
      actions={
        <Button size="sm" onClick={() => setInviting(true)}>
          <Plus aria-hidden />
          Invite a family
        </Button>
      }
    >
      {families.error && <ErrorNote error={families.error} />}
      {rows.length > 0 && (
        <p className="t-body-sm m-0 text-ink-muted">
          {rows.length} {rows.length === 1 ? 'family' : 'families'}, {active} active
        </p>
      )}
      <Table aria-label="Families">
        <thead>
          <tr>
            <th>Family</th>
            <th>People</th>
            <th>Last active</th>
            <th>Kitchen · List · Recipes</th>
            <th>Created</th>
            <th>Status</th>
            <th>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && !families.isPending && (
            <tr>
              <td colSpan={7} className="text-ink-muted">
                No families yet.
              </td>
            </tr>
          )}
          {rows.map((f) => (
            <FamilyRow
              key={f.id}
              family={f}
              mine={!!me?.households.some((h) => h.householdId === f.id)}
              max={me?.maxPeople}
            />
          ))}
        </tbody>
      </Table>
      <Dialog open={inviting} onOpenChange={setInviting}>
        {inviting && <CreateInvite initialKind="family" />}
      </Dialog>
    </AdminPage>
  )
}

function FamilyRow({ family: f, mine, max }: { family: AdminFamily; mine: boolean; max?: number }) {
  const update = useUpdateFamily()
  const set = (disabled: boolean) =>
    update.mutate(
      { householdId: f.id, disabled },
      {
        onSuccess: () =>
          toast({ title: disabled ? `${f.name} paused` : `${f.name} resumed`, tone: 'success' }),
        onError: (e) =>
          toast({ title: 'Could not change the family', description: errorText(e), tone: 'error' }),
      },
    )
  return (
    <tr>
      <td className="font-semibold">{f.name}</td>
      <td>
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {f.members.map((m) => (
            <li key={m.id} className="flex items-center gap-1.5 whitespace-nowrap">
              <span className={m.status === 'active' ? undefined : 'text-ink-muted'}>
                {m.displayName}
              </span>
              {m.role === 'owner' && <Badge tone="brand">owner</Badge>}
              {m.status !== 'active' && <Badge tone="soon">{m.status}</Badge>}
            </li>
          ))}
        </ul>
        <span className="text-[12.5px] text-ink-muted">
          {f.members.length}
          {max ? ` of ${max}` : ''}
          {f.pendingInvites > 0 ? `, ${f.pendingInvites} invited` : ''}
        </span>
      </td>
      <td className="whitespace-nowrap">{f.lastActiveAt ? formatTime(f.lastActiveAt) : 'Never'}</td>
      <td className="tabular whitespace-nowrap">
        {f.kitchenItems} · {f.listItems} · {f.recipes}
      </td>
      <td className="whitespace-nowrap">{formatTime(f.createdAt)}</td>
      <td>
        <Badge tone={f.disabled ? 'neutral' : 'fresh'}>{f.disabled ? 'paused' : 'active'}</Badge>
      </td>
      <td className="text-right">
        {f.disabled ? (
          <Button size="sm" variant="ghost" disabled={update.isPending} onClick={() => set(false)}>
            <Play aria-hidden />
            Resume
          </Button>
        ) : (
          !mine && (
            <Confirm
              title={`Pause ${f.name}?`}
              description="Its people can't open it until you resume it. Nothing is deleted."
              confirm="Pause family"
              onConfirm={() => set(true)}
            >
              <Button size="sm" variant="ghost" disabled={update.isPending}>
                <Pause aria-hidden />
                Pause
              </Button>
            </Confirm>
          )
        )}
      </td>
    </tr>
  )
}
