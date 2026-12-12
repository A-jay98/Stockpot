import { createContext, type ReactNode, useContext, useEffect } from 'react'

/** Extra header actions the app shell offers every page (the notification bell). */
export const ShellActionsContext = createContext<ReactNode>(null)

export const useShellActions = () => useContext(ShellActionsContext)

/** Lets a full-screen mode (shopping mode) hide the phone tab bar while it shows. */
export const HideTabsContext = createContext<(hidden: boolean) => void>(() => {})

/** Hides the phone tab bar while `hidden` and the caller is mounted. */
export function useHideTabs(hidden: boolean) {
  const set = useContext(HideTabsContext)
  useEffect(() => {
    if (!hidden) return
    set(true)
    return () => set(false)
  }, [hidden, set])
}
