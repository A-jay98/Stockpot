import { expect, test } from 'vitest'
import { mealId, mealKey } from './keys'

test('names that differ only in case, spacing or encoding are the same meal', () => {
  expect(mealKey('  Mac  and\tCheese ')).toBe('mac and cheese')
  // Composed and decomposed accents; full-width letters.
  expect(mealKey('Cre\u0300me bru\u0302le\u0301e')).toBe(mealKey('Crème Brûlée'))
  expect(mealKey('Ｐｈｏ')).toBe('pho')
})

test('accents, emoji and Persian are kept', () => {
  expect(mealKey('Crème')).not.toBe(mealKey('Creme'))
  expect(mealKey('🌮  Tacos')).toBe('🌮 tacos')
  expect(mealKey(' قورمه  سبزی ')).toBe('قورمه سبزی')
  // Arabic presentation forms fold to the plain letters.
  expect(mealKey('\uFEB3\uFE92\uFEB0\uFBFD')).toBe('سبزی')
})

test('the id depends on the household and the key only', () => {
  const home = '0190a1b2-0000-7000-8000-0000000000a1'
  const cabin = '0190a1b2-0000-7000-8000-0000000000a2'
  expect(mealId(home, 'Mac and cheese')).toBe(mealId(home, ' mac AND  cheese'))
  expect(mealId(home, 'Mac and cheese')).not.toBe(mealId(cabin, 'Mac and cheese'))
  expect(mealId(home, 'Mac and cheese')[14]).toBe('5')
})
