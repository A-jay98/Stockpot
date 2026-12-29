import { CookingPot, Ellipsis, List, type LucideIcon, Refrigerator } from 'lucide-react'
import type { AddTarget } from '../features/add'

export type NavItem = {
  to: string
  label: string
  icon: LucideIcon
  /** Other path prefixes that belong to this tab (its sub-pages). */
  also?: string[]
}

/** The four tab destinations (architecture-ux-aplus §1). The + action sits between Kitchen and Cook. */
export const primaryNav = {
  list: { to: '/', label: 'List', icon: List },
  kitchen: { to: '/kitchen', label: 'Kitchen', icon: Refrigerator, also: ['/products'] },
  cook: { to: '/cook', label: 'Cook', icon: CookingPot, also: ['/recipes'] },
  more: {
    to: '/more',
    label: 'More',
    icon: Ellipsis,
    also: ['/settings', '/capture', '/captures', '/receipts'],
  },
} satisfies Record<string, NavItem>

/** Tabs left of the + action, then right of it. The sidebar uses the same order. */
export const tabsBeforeAdd: NavItem[] = [primaryNav.list, primaryNav.kitchen]
export const tabsAfterAdd: NavItem[] = [primaryNav.cook, primaryNav.more]

const under = (pathname: string, base: string) =>
  pathname === base || pathname.startsWith(`${base}/`)

/** + follows the tab: on Kitchen it adds to Kitchen, everywhere else to the List. */
export const addTargetFor = (pathname: string): AddTarget =>
  under(pathname, primaryNav.kitchen.to) ? 'kitchen' : 'list'

/** Whether a tab is the current one: its own page or one of its sub-pages. The List is `/` only. */
export const isActive = (item: NavItem, pathname: string) =>
  item.to === '/'
    ? pathname === '/'
    : [item.to, ...(item.also ?? [])].some((base) => under(pathname, base))
