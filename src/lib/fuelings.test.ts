import { describe, expect, it } from 'vitest'
import { calculateBalanceDelta } from './accounting'
import { buildFuelingWriteRanges, formatQuantity, readFuelings, summarizeFuelings } from './fuelings'
import { findFirstEmptyRow } from './sheetRows'
import type { SheetRows } from '../services/sheets'

describe('fueling records and indicators', () => {
  it('shows records without liters or odometer without NaN or errors', () => {
    const rows: SheetRows = [
      ['Data', 'Odômetro (km)', 'Litros', 'Valor total (R$)', 'Preço por litro (auto)', 'Posto', 'Forma de pagamento', 'Km rodados (auto)', 'Consumo km/L (auto)', 'Custo por km (auto)', 'Observação'],
      ['16/12/2026', '', '', 'R$ 75,00', '', 'Posto Canadá', 'Cartão de crédito', '', '', '', ''],
    ]
    const records = readFuelings(rows)
    const summary = summarizeFuelings(records, '2026-12')

    expect(records).toHaveLength(1)
    expect(records[0].station).toBe('Posto Canadá')
    expect(records[0].liters).toBeNull()
    expect(records[0].odometerKm).toBeNull()
    expect(formatQuantity(records[0].liters, 'L')).toBe('—')
    expect(summary.monthlySpend).toBe(75)
    expect(summary.monthlyLiters).toBe(0)
    expect(summary.averagePricePerLiter).toBeNull()
    expect(summary.averageConsumption).toBeNull()
    expect(summary.averageCostPerKm).toBeNull()
    expect(summary.latestOdometer).toBeNull()
  })

  it('excludes incomplete values when calculating fuel-consumption averages', () => {
    const records = readFuelings([
      ['Data', 'Odômetro', 'Litros', 'Valor total', 'Preço/litro', 'Posto', 'Pagamento', 'Km rodados', 'Consumo', 'Custo/km', 'Observação'],
      ['17/12/2026', '12345', '10', 'R$ 60,00', '6,00', 'A', 'Pix', '100', '10,0', '0,60', ''],
      ['16/12/2026', '', '', '75', '', 'B', 'Cartão de crédito', '', '', '', ''],
    ])
    const summary = summarizeFuelings(records, '2026-12')

    expect(summary.averagePricePerLiter).toBe(6)
    expect(summary.averageConsumption).toBe(10)
    expect(summary.averageCostPerKm).toBe(0.6)
    expect(summary.monthlyLiters).toBe(10)
  })

  it('finds the first empty fueling row from column A without appending', () => {
    expect(findFirstEmptyRow([['2026-12-16'], [''], ['2026-12-18']], 2, 201)).toBe(3)
    expect(findFirstEmptyRow([['2026-12-16'], ['2026-12-17']], 2, 3)).toBeNull()
  })

  it('writes only input columns and preserves formula columns', () => {
    const updates = buildFuelingWriteRanges(12, {
      date: '2026-12-17',
      odometerKm: null,
      liters: null,
      total: 75,
      station: ' Posto Canadá ',
      paymentMethod: 'Pix',
      observation: ' teste ',
    })

    expect(updates.map(({ range }) => range)).toEqual([
      'Abastecimentos!A12:D12',
      'Abastecimentos!F12:G12',
      'Abastecimentos!K12',
    ])
    expect(updates.flatMap(({ values }) => values.flat())).toEqual([
      '2026-12-17', '', '', 75, 'Posto Canadá', 'Pix', 'teste',
    ])
  })

  it('does not deduct credit-card fuelings but deducts Pix fuelings', () => {
    expect(calculateBalanceDelta('expense', 75, false)).toBe(0)
    expect(calculateBalanceDelta('expense', 75, true)).toBe(-75)
  })
})
