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
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { AccountSheet } from '../../app/AccountSheet'
import { Page } from '../../app/Page'
import { Badge, List, ListItem, Switch } from '../../ui'
import { useMe } from '../auth/session'
import { useCaptures } from '../capture/hooks'

type Row = {
  icon: LucideIcon
  title: ReactNode
  subtitle?: ReactNode
  to?: string
  trailing?: ReactNode
}

const chevron = <ChevronRight className="size-4 text-ink-muted" aria-hidden />

/** One card of rows; a row with `to` is a link, one without is shown but not wired yet. */
function Section({ label, rows }: { label: string; rows: Row[] }) {
  return (
    <section aria-label={label} className="flex flex-col gap-2">
      <h2 className="t-label m-0 px-1 text-ink-muted">{label}</h2>
      <List>
        {rows.map(({ icon: Icon, title, subtitle, to, trailing }) =>
          to ? (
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
              className="opacity-60"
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
  const toReview = useCaptures().filter((c) => c.status === 'review').length

  return (
    <Page title="More">
      <List>
        <ListItem
          asChild
          leading={<UserRound />}
          title={me?.user.displayName ?? 'Profile'}
          subtitle={isAdmin ? 'Admin · name, passkeys, devices' : 'Name, passkeys, devices'}
          trailing={chevron}
        >
          <Link to="/settings/profile" />
        </ListItem>
      </List>
      <Section
        label={household ? `Household · ${household.name}` : 'Household'}
        rows={[
          { icon: UserPlus, title: 'Invite someone', subtitle: 'Coming soon' },
          {
            icon: Radio,
            title: 'Show when I’m shopping',
            subtitle: 'Others see it live on the List. Off by default.',
            trailing: <Switch aria-label="Show when I’m shopping" checked={false} disabled />,
          },
        ]}
      />
      <Section
        label="Capture"
        rows={[
          {
            icon: Receipt,
            title: 'Receipts',
            to: '/captures',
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
          { icon: History, title: 'Quick add', to: '/capture' },
        ]}
      />
      <Section
        label="Shopping"
        rows={[
          { icon: Store, title: 'Stores & walking order', to: '/settings/stores' },
          { icon: Tag, title: 'Learned names', to: '/settings/names' },
          { icon: Refrigerator, title: 'Fill your kitchen again', subtitle: 'Coming soon' },
        ]}
      />
      <Section
        label="App"
        rows={[
          { icon: Bell, title: 'Alerts & Telegram', to: '/settings/notifications' },
          { icon: SlidersHorizontal, title: 'Settings', to: '/settings' },
          { icon: Sparkles, title: 'What’s new', to: '/settings/whats-new' },
          { icon: Flag, title: 'Report a problem', subtitle: 'From any item’s menu for now' },
          ...(isAdmin ? [{ icon: Shield, title: 'Admin', to: '/admin' }] : []),
        ]}
      />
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
