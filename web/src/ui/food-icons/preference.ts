import { useSyncExternalStore } from 'react'

// "Colourful food icons": per device (localStorage), default on. Only an
// explicit "off" is stored, so devices that never chose get the new default.
const STORAGE_KEY = 'stockpot.colourfulFoodIcons'
const listeners = new Set<() => void>()

function read(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== '0'
  } catch {
    return true
  }
}

let current = read()

export function setColourfulIcons(on: boolean) {
  current = on
  try {
    if (on) localStorage.removeItem(STORAGE_KEY)
    else localStorage.setItem(STORAGE_KEY, '0')
  } catch {
    // Storage blocked: the choice lasts for this session only.
  }
  for (const l of listeners) l()
}

export function useColourfulIcons(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => current,
    () => current,
  )
  return [on, setColourfulIcons]
}
