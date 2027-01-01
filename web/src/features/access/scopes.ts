import type { Scope } from './api'

/** What each scope means, in the order people see them. J ID shows the same words. */
export const scopeText: Record<Scope, { name: string; detail: string }> = {
  'list:read': { name: 'See the List', detail: 'Items, amounts, stores and who added them' },
  'list:add': { name: 'Add to the List', detail: 'Can’t see, change or remove anything' },
  'list:write': { name: 'Change the List', detail: 'Add, tick off, edit and remove items' },
  'kitchen:read': {
    name: 'See the Kitchen',
    detail: 'What you have, where it is and when it expires',
  },
  'kitchen:write': { name: 'Change the Kitchen', detail: 'Add food, mark it low or used up' },
}

export const allScopes = Object.keys(scopeText) as Scope[]

/** Known scopes in display order; one this version doesn't know yet is left out. */
export const inOrder = (scopes: readonly Scope[]) => allScopes.filter((s) => scopes.includes(s))

/** "See the List and 1 more", for a row. */
export function brief(scopes: readonly Scope[]): string {
  const [first, ...more] = inOrder(scopes)
  if (!first) return 'No access'
  return scopeText[first].name + (more.length > 0 ? ` and ${more.length} more` : '')
}
