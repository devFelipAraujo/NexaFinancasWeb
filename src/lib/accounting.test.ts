import { describe, expect, it } from 'vitest'
import { calculateBalanceAdjustment, calculateBalanceDelta } from './accounting'

describe('calculateBalanceDelta', () => {
  it('adds only received income to the real bank balance', () => {
    expect(calculateBalanceDelta('income', 1250, true)).toBe(1250)
    expect(calculateBalanceDelta('income', 1250, false)).toBe(0)
  })

  it('subtracts paid expenses and leaves unpaid credit purchases unchanged', () => {
    expect(calculateBalanceDelta('expense', 420, true)).toBe(-420)
    expect(calculateBalanceDelta('expense', 420, false)).toBe(0)
  })

  it('adjusts the bank balance only for the difference between settled values', () => {
    expect(calculateBalanceAdjustment('expense', 100, true, 150, true)).toBe(-50)
    expect(calculateBalanceAdjustment('income', 100, true, 100, false)).toBe(-100)
    expect(calculateBalanceAdjustment('expense', 100, false, 150, false)).toBe(0)
  })
})
