import { describe, expect, it } from 'vitest'
import { findFirstEmptyRow } from './sheetRows'

describe('findFirstEmptyRow', () => {
  it('uses the first empty slot in the prepared wishes range', () => {
    expect(findFirstEmptyRow([['Já usada'], [''], ['Depois']], 2, 101)).toBe(3)
  })

  it('returns the last prepared row instead of appending to row 102', () => {
    const filledRows = Array.from({ length: 99 }, (_, index) => [`W${index}`])
    expect(findFirstEmptyRow(filledRows, 2, 101)).toBe(101)
  })

  it('reports a full prepared range instead of using row 102', () => {
    const filledRows = Array.from({ length: 100 }, (_, index) => [`W${index}`])
    expect(findFirstEmptyRow(filledRows, 2, 101)).toBeNull()
  })
})
