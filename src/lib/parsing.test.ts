import { describe, expect, it } from 'vitest'
import { formatDate, parseCurrency, parseDate } from './parsing'

describe('parseCurrency', () => {
  it.each([
    ['R$ 1.314,74', 1314.74],
    ['1314,74', 1314.74],
    ['1700', 1700],
    ['-R$ 25,50', -25.5],
    ['', null],
  ])('parses %s', (input, expected) => {
    expect(parseCurrency(input)).toBe(expected)
  })
})

describe('parseDate', () => {
  it.each([
    ['17/12/2026', new Date(2026, 11, 17)],
    ['2026-12-17', new Date(2026, 11, 17)],
    ['dez./2026', new Date(2026, 11, 1)],
  ])('parses %s', (input, expected) => {
    expect(parseDate(input)?.getTime()).toBe(expected.getTime())
  })

  it('formats dates in Brazilian order', () => {
    expect(formatDate('2026-12-17')).toBe('17/12/2026')
  })

  it('rejects invalid calendar dates', () => {
    expect(parseDate('31/02/2026')).toBeNull()
  })
})
