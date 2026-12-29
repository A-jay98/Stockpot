import {
  Bell,
  ChevronRight,
  Flag,
  History,
  LogOut,
  type LucideIcon,
  Radio,
  Receipt,
  Refrigerator,
  ScanBarcode,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Store,
  Tag,
  UserPlus,
  UserRound,
} from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Link } from 'react-router'
import { AccountSheet } from '../../app/AccountSheet'
import { Page } from '../../app/Page'
import { dispatch } from '../../offline/outbox'
import { Badge, List, ListItem, Switch } from '../../ui'
import { useMe } from '../auth/session'
import { useMembers } from '../household/members'
import { sharePresence, useSharePresence } from '../household/presence'
import { useReceipts } from '../receipts/hooks'
import '../shopping/mode/commands'
import { InviteSheet } from './InviteSheet'
import { ReportProblemSheet } from './ReportProblemSheet'

type Row = {
  icon: LucideIcon
  title: ReactNode
  subtitle?: ReactNode
  to?: string
  onClick?: () => void
  trailing?: ReactNode
  /** The trailing control does the work (a switch), so the row isn't dimmed as "not wired yet". */
  control?: boolean
}

const chevron = <ChevronRight className="size-4 text-ink-muted" aria-hidden />

/** One card of rows; a row with `to` is a link, with `onClick` a button, else shown but not wired yet. */
function Section({ label, rows }: { label: string; rows: Row[] }) {
  return (
    <section aria-label={label} className="flex flex-col gap-2">
      <h2 className="t-label m-0 px-1 text-ink-muted">{label}</h2>
      <List>
        {rows.map(({ icon: Icon, title, subtitle, to, onClick, trailing, control }) =>
          onClick ? (
            <ListItem
              key={String(title)}
              asChild
              leading={<Icon />}
              title={title}
              subtitle={subtitle}
              trailing={trailing ?? chevron}
            >
              <button
                type="button"
                onClick={onClick}
                className="w-full border-0 bg-transparent text-left text-ink"
              />
            </ListItem>
          ) : to ? (
            <ListItem
              key={to}
              asChild
              leading={<Icon />}
              title={title}
              subtitle={subtitle}
              trailing={trailing ?? chevron}
            >
              <Link to={to} />
            </ListItem>
          ) : (
            <ListItem
              key={String(title)}
              leading={<Icon />}
              title={title}
              subtitle={subtitle}
              trailing={trailing}
              className={control ? undefined : 'opacity-60'}
            />
          ),
        )}
      </List>
    </section>
  )
}

/** More (architecture-ux-aplus §7): everything that isn't a daily screen, in four groups. */
export function MorePage() {
  const me = useMe().data
  const isAdmin = me?.user.systemRole === 'admin'
  const household = me?.households.find((h) => h.householdId === me.activeHouseholdId)
  const toReview = (useReceipts() ?? []).filter((c) => c.status === 'review').length
  const canInvite = isAdmin || household?.role === 'owner'
  const [sheet, setSheet] = useState<'invite' | 'report' | null>(null)
  useMembers() // brings the server's "Show when I'm shopping" to this device
  const sharing = useSharePresence()

  return (
    <Page title="More">
      <List>
        <ListItem
          asChild
          leading={<UserRound />}
          title={me?.user.displayName ?? 'Profile'}
          subtitle={isAdmin ? 'Admin · account, devices' : 'Account, devices'}
          trailing={chevron}
        >
          <Link to="/settings/profile" />
        </ListItem>
      </List>
      <Section
        label={household ? `Household · ${household.name}` : 'Household'}
        rows={[
          canInvite && household
            ? {
                icon: UserPlus,
                title: 'Invite someone',
                subtitle: 'A one-time link to join this household',
                onClick: () => setSheet('invite'),
              }
            : { icon: UserPlus, title: 'Invite someone', subtitle: 'Ask the household’s owner' },
          {
            icon: Radio,
            title: 'Show when I’m shopping',
            subtitle: 'Others see it live on the List. Off by default.',
            control: true,
            trailing: (
              <Switch
                aria-label="Show when I’m shopping"
                checked={sharing}
                onCheckedChange={(on) => {
                  sharePresence.set(on)
                  void dispatch('shopping.presence.set', { share: on })
                }}
              />
            ),
          },
        ]}
      />
      <Section
        label="Capture"
        rows={[
          {
            icon: Receipt,
            title: 'Receipts',
            subtitle: 'Photos and prices',
            to: '/receipts',
            ...(toReview > 0 && {
              trailing: (
                <span className="flex items-center gap-1.5">
                  <Badge tone="soon">{toReview} to review</Badge>
                  {chevron}
                </span>
              ),
            }),
          },
          { icon: ScanBarcode, title: 'Scan a barcode', to: '/capture?tab=scan' },
          { icon: History, title: 'Quick add history', to: '/captures' },
        ]}
      />
      <Section
        label="Shopping"
        rows={[
          { icon: Store, title: 'Stores & walking order', to: '/settings/stores' },
          { icon: Tag, title: 'Learned names', to: '/settings/names' },
          { icon: Refrigerator, title: 'Fill your kitchen again', to: '/kitchen/fill' },
        ]}
      />
      <Section
        label="App"
        rows={[
          { icon: Bell, title: 'Alerts', to: '/settings/notifications' },
          { icon: SlidersHorizontal, title: 'Settings', to: '/settings' },
          { icon: Sparkles, title: 'What’s new', to: '/settings/whats-new' },
          {
            icon: Flag,
            title: 'Report a problem',
            subtitle: 'A wrong unit, match or icon',
            onClick: () => setSheet('report'),
          },
          ...(isAdmin ? [{ icon: Shield, title: 'Admin', to: '/admin' }] : []),
        ]}
      />
      {household && (
        <InviteSheet
          open={sheet === 'invite'}
          onClose={() => setSheet(null)}
          householdId={household.householdId}
          householdName={household.name}
        />
      )}
      <ReportProblemSheet open={sheet === 'report'} onClose={() => setSheet(null)} />
      <AccountSheet
        trigger={
          <button
            type="button"
            className="flex w-full items-center gap-3 rounded-lg border-0 bg-surface px-4 py-[11px] text-left text-ink shadow-card hover:bg-surface-2"
          >
            <span className="grid size-[38px] shrink-0 place-items-center rounded-[10px] bg-surface-2 text-ink-muted [&_svg]:size-[19px]">
              <LogOut aria-hidden />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-semibold">Account</span>
              <span className="text-[13px] leading-5 text-ink-muted">
                Theme, household, sign out
              </span>
            </span>
            {chevron}
          </button>
        }
      />
    </Page>
  )
}
