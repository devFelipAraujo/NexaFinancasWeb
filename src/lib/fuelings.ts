import { parseCurrency, parseDate } from './parsing'
import type { SheetRows } from '../services/sheets'

export interface FuelingRecord {
  rowNumber: number
  date: string
  odometerKm: number | null
  liters: number | null
  total: number
  pricePerLiter: number | null
  station: string
  paymentMethod: string
  kilometersDriven: number | null
  consumptionKmPerLiter: number | null
  costPerKm: number | null
  observation: string
}

export interface FuelingSummary {
  monthlySpend: number
  monthlyLiters: number
  averagePricePerLiter: number | null
  averageConsumption: number | null
  averageCostPerKm: number | null
  latestOdometer: number | null
}

export interface FuelingWriteValues {
  date: string
  odometerKm: number | null
  liters: number | null
  total: number
  station: string
  paymentMethod: string
  observation: string
}

export function buildFuelingWriteRanges(
  rowNumber: number,
  draft: FuelingWriteValues,
): Array<{ range: string; values: (string | number)[][] }> {
  return [
    {
      range: `Abastecimentos!A${rowNumber}:D${rowNumber}`,
      values: [[draft.date, draft.odometerKm ?? '', draft.liters ?? '', draft.total]],
    },
    {
      range: `Abastecimentos!F${rowNumber}:G${rowNumber}`,
      values: [[draft.station.trim(), draft.paymentMethod]],
    },
    {
      range: `Abastecimentos!K${rowNumber}`,
      values: [[draft.observation.trim()]],
    },
  ]
}

export function readFuelings(rows: SheetRows): FuelingRecord[] {
  return rows.slice(1).flatMap((row, index) => {
    const date = row[0]?.trim()
    const total = parseCurrency(row[3])
    if (!date || !parseDate(date) || total === null) return []

    return [{
      rowNumber: index + 2,
      date,
      odometerKm: parseCurrency(row[1]),
      liters: parseCurrency(row[2]),
      total,
      pricePerLiter: parseCurrency(row[4]),
      station: row[5] ?? '',
      paymentMethod: row[6] ?? '',
      kilometersDriven: parseCurrency(row[7]),
      consumptionKmPerLiter: parseCurrency(row[8]),
      costPerKm: parseCurrency(row[9]),
      observation: row[10] ?? '',
    }]
  }).sort((left, right) => (parseDate(right.date)?.getTime() ?? 0) - (parseDate(left.date)?.getTime() ?? 0))
}

export function summarizeFuelings(records: FuelingRecord[], currentMonth: string): FuelingSummary {
  const monthRecords = records.filter((record) => dateMonthKey(record.date) === currentMonth)
  return {
    monthlySpend: sum(monthRecords.map((record) => record.total)),
    monthlyLiters: sum(monthRecords.flatMap((record) => record.liters === null ? [] : [record.liters])),
    averagePricePerLiter: average(records.flatMap((record) => record.pricePerLiter === null ? [] : [record.pricePerLiter])),
    averageConsumption: average(records.flatMap((record) => record.consumptionKmPerLiter === null ? [] : [record.consumptionKmPerLiter])),
    averageCostPerKm: average(records.flatMap((record) => record.costPerKm === null ? [] : [record.costPerKm])),
    latestOdometer: records.find((record) => record.odometerKm !== null)?.odometerKm ?? null,
  }
}

export function dateMonthKey(value: string): string | null {
  const date = parseDate(value)
  if (!date) return null
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

export function formatQuantity(value: number | null, suffix = ''): string {
  if (value === null || !Number.isFinite(value)) return '—'
  const formatted = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 2 }).format(value)
  return suffix ? `${formatted} ${suffix}` : formatted
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0)
}

function average(values: number[]): number | null {
  return values.length ? sum(values) / values.length : null
}
