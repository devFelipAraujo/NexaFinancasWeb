import { describe, expect, it } from 'vitest'
import { calculateBalanceDelta } from './accounting'

describe('calculateBalanceDelta', () => {
  it('adds only received income to the real bank balance', () => {
    expect(calculateBalanceDelta('income', 1250, true)).toBe(1250)
    expect(calculateBalanceDelta('income', 1250, false)).toBe(0)
  })

  it('subtracts paid expenses and leaves unpaid credit purchases unchanged', () => {
    expect(calculateBalanceDelta('expense', 420, true)).toBe(-420)
    expect(calculateBalanceDelta('expense', 420, false)).toBe(0)
  })
})
