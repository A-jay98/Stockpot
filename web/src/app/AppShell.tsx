import { Plus, Shield, UserRound } from 'lucide-react'
import { useState } from 'react'
import { Link, NavLink, Outlet, useLocation } from 'react-router'
import { AddSheetProvider, useAddSheet } from '../features/add'
import { useMe } from '../features/auth/session'
import { NotificationBell } from '../features/notifications/NotificationBell'
import { WelcomeTour } from '../features/onboarding'
import { RejectedSheet } from '../offline/RejectedSheet'
import { useReplicaSync } from '../offline/useReplicaSync'
import { OfflineIndicator } from '../pwa/OfflineIndicator'
import { Button, cn } from '../ui'
import { AccountSheet } from './AccountSheet'
import { Lockup } from './Logo'
import { addTargetFor, isActive, type NavItem, tabsAfterAdd, tabsBeforeAdd } from './nav'
import { HideTabsContext, ShellActionsContext } from './shell-context'

const sideLink =
  'flex items-center gap-2.5 rounded-md px-2.5 py-[9px] font-semibold text-ink-muted no-underline hover:bg-surface-2 aria-[current=page]:bg-brand-soft aria-[current=page]:text-brand [&_svg]:size-5'
const tabLink =
  'flex flex-col items-center gap-[3px] py-1 text-[11px] font-semibold text-ink-muted no-underline aria-[current=page]:text-brand [&_svg]:size-5'

/** Phones: content + bottom tab bar. From `md` up: side nav + content. */
export function AppShell() {
  return (
    <AddSheetProvider>
      <Shell />
    </AddSheetProvider>
  )
}

function Shell() {
  const me = useMe().data
  const isAdmin = me?.user.systemRole === 'admin'
  useReplicaSync(me?.activeHouseholdId ?? undefined)
  const { pathname } = useLocation()
  const addSheet = useAddSheet()
  const target = addTargetFor(pathname)
  const addLabel = target === 'kitchen' ? 'Add to Kitchen' : 'Add to List'
  const openAdd = () => addSheet.open({ target })
  const current = (item: NavItem) => (isActive(item, pathname) ? ('page' as const) : undefined)
  const [tabsHidden, setTabsHidden] = useState(false)

  return (
    <div className="flex min-h-dvh flex-col md:grid md:grid-cols-[232px_minmax(0,1fr)]">
      <nav
        aria-label="Main"
        className="sticky top-0 hidden h-dvh flex-col gap-0.5 border-r border-border bg-surface px-3 py-[18px] md:flex"
      >
        <Lockup className="mx-2 mb-[18px]" />
        <Button className="mb-3.5 justify-start" onClick={openAdd}>
          <Plus aria-hidden />
          {addLabel}
        </Button>
        {[...tabsBeforeAdd, ...tabsAfterAdd].map((item) => (
          <Link key={item.to} to={item.to} aria-current={current(item)} className={sideLink}>
            <item.icon aria-hidden />
            {item.label}
          </Link>
        ))}
        <div className="flex-1" />
        {isAdmin && (
          <NavLink to="/admin" className={sideLink}>
            <Shield aria-hidden />
            Admin
          </NavLink>
        )}
        <AccountSheet
          trigger={
            <button type="button" className={cn(sideLink, 'border-0 bg-transparent text-left')}>
              <UserRound aria-hidden />
              Account
            </button>
          }
        />
      </nav>

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="sticky top-0 z-30 bg-bg pt-safe-top md:pt-0">
          <OfflineIndicator />
          <RejectedSheet />
        </div>
        <main
          className={cn(
            'flex flex-1 flex-col md:pb-0',
            !tabsHidden && 'pb-[calc(92px+env(safe-area-inset-bottom))]',
          )}
        >
          <HideTabsContext value={setTabsHidden}>
            <ShellActionsContext value={<NotificationBell />}>
              <Outlet />
            </ShellActionsContext>
          </HideTabsContext>
        </main>
      </div>

      <nav
        aria-label="Tabs"
        hidden={tabsHidden}
        className={cn(
          'fixed inset-x-0 bottom-0 z-30 grid-cols-5 items-end border-t border-border bg-surface px-2 pt-2 pb-[max(10px,env(safe-area-inset-bottom))] md:hidden',
          tabsHidden ? 'hidden' : 'grid',
        )}
      >
        {tabsBeforeAdd.map((item) => (
          <Link key={item.to} to={item.to} aria-current={current(item)} className={tabLink}>
            <item.icon aria-hidden />
            {item.label}
          </Link>
        ))}
        <button
          type="button"
          aria-label={addLabel}
          onClick={openAdd}
          className="flex flex-col items-center gap-[3px] border-0 bg-transparent p-0 py-1 text-[11px] font-semibold text-brand"
        >
          <span className="-mt-[26px] grid size-[52px] place-items-center rounded-full bg-brand text-on-brand shadow-sheet [&_svg]:size-[26px]">
            <Plus aria-hidden />
          </span>
          <span aria-hidden>{target === 'kitchen' ? 'to Kitchen' : 'to List'}</span>
        </button>
        {tabsAfterAdd.map((item) => (
          <Link key={item.to} to={item.to} aria-current={current(item)} className={tabLink}>
            <item.icon aria-hidden />
            {item.label}
          </Link>
        ))}
      </nav>
      <WelcomeTour />
    </div>
  )
}
