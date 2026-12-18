import { describe, expect, it } from 'vitest'
import { findFirstAvailableBlock, findFirstEmptyRow, findNextAppendRow } from './sheetRows'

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

  it('uses the first free row after the six existing wishes', () => {
    expect(findFirstEmptyRow(Array.from({ length: 6 }, (_, index) => [`W${index}`]), 2, 101)).toBe(8)
  })

  it('finds enough contiguous empty rows for an installment block', () => {
    expect(findFirstAvailableBlock([['A'], [''], ['B'], [''], ['']], 2, 6, 2)).toBe(5)
    expect(findFirstAvailableBlock([['A'], [''], ['B']], 2, 4, 2)).toBeNull()
  })

  it('appends fuelings after the last used row instead of reusing a gap', () => {
    expect(findNextAppendRow([['F1'], [''], ['F3']], 2, 10)).toBe(5)
    expect(findNextAppendRow([], 2, 10)).toBe(2)
    expect(findNextAppendRow([['F1'], ['F2']], 2, 3)).toBeNull()
  })
})
