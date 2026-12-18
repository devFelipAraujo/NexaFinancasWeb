import { parseCurrency, parseDate } from './parsing'
import { normalize } from './summary'
import type { SheetRows } from '../services/sheets'

export type CardStatus = 'Aberta' | 'Futura' | 'Paga'

export interface CardRecord {
  rowNumber: number
  purchaseDate: string
  description: string
  category: string
  purchaseTotal: number
  installment: number
  installments: number
  installmentAmount: number
  invoiceMonth: string
  closingDate: string
  dueDate: string
  status: CardStatus
  origin: string
  observation: string
}

export interface CardTotals {
  openInvoice: number
  usedLimit: number
}

export interface CardInstallment {
  installment: number
  installments: number
  amount: number
  invoiceMonth: string
  status: CardStatus
}

export function buildCardInstallmentPlan(
  purchaseDate: string,
  total: number,
  installments: number,
  closingDay: number,
  today: string,
): CardInstallment[] {
  if (!Number.isFinite(total) || total <= 0 || !Number.isInteger(installments) || installments < 1) {
    throw new Error('Valor total ou quantidade de parcelas inválidos.')
  }
  const firstInvoiceMonth = invoiceMonthForPurchase(purchaseDate, closingDay)
  const parsedToday = parseDate(today)
  if (!parsedToday) throw new Error('Data atual inválida para calcular a fatura.')
  const currentMonth = currentInvoiceMonth(parsedToday, closingDay)
  return Array.from({ length: installments }, (_, index) => {
    const invoiceMonth = advanceInvoiceMonth(firstInvoiceMonth, index)
    return {
      installment: index + 1,
      installments,
      amount: total / installments,
      invoiceMonth,
      status: invoiceMonth > currentMonth ? 'Futura' : 'Aberta',
    }
  })
}

export function readCardRecords(rows: SheetRows): CardRecord[] {
  return rows.slice(1).flatMap((row, index) => {
    const purchaseTotal = parseCurrency(row[3])
    const installment = Number(row[4])
    const installments = Number(row[5])
    const parsedInstallmentAmount = parseCurrency(row[6])
    const invoiceMonth = monthKey(row[7])
    const status = parseCardStatus(row[10])
    if (
      !row[1]?.trim() ||
      purchaseTotal === null ||
      !Number.isInteger(installment) ||
      !Number.isInteger(installments) ||
      installments < 1 ||
      installment < 1 ||
      !invoiceMonth ||
      !status
    ) return []

    return [{
      rowNumber: index + 2,
      purchaseDate: row[0] ?? '',
      description: row[1].trim(),
      category: row[2] ?? '',
      purchaseTotal,
      installment,
      installments,
      installmentAmount: parsedInstallmentAmount ?? purchaseTotal / installments,
      invoiceMonth,
      closingDate: row[8] ?? '',
      dueDate: row[9] ?? '',
      status,
      origin: row[11] ?? '',
      observation: row[12] ?? '',
    }]
  })
}

export function summarizeCard(records: CardRecord[]): CardTotals {
  return records.reduce<CardTotals>((totals, record) => {
    const amount = Math.round(record.installmentAmount * 100) / 100
    if (record.status === 'Aberta') totals.openInvoice += amount
    if (record.status !== 'Paga') totals.usedLimit += amount
    return totals
  }, { openInvoice: 0, usedLimit: 0 })
}

export function effectiveCardRecords(records: CardRecord[], closingDay: number, today: string): CardRecord[] {
  const parsedToday = parseDate(today)
  if (!parsedToday) return records
  const currentMonth = currentInvoiceMonth(parsedToday, closingDay)
  return records.map((record) => ({
    ...record,
    status: record.status === 'Futura' && record.invoiceMonth <= currentMonth
      ? 'Aberta'
      : record.status,
  }))
}

export function invoiceMonthForPurchase(purchaseDate: string, closingDay: number): string {
  const date = parseDate(purchaseDate)
  if (!date || !Number.isInteger(closingDay) || closingDay < 1 || closingDay > 31) {
    throw new Error('Data da compra ou dia de fechamento inválido.')
  }
  const year = date.getFullYear()
  const month = date.getMonth() + (date.getDate() > closingDay ? 1 : 0)
  return monthString(year, month)
}

export function advanceInvoiceMonth(month: string, offset: number): string {
  const parsed = month.match(/^(\d{4})-(\d{2})$/)
  const date = parsed ? null : parseDate(month)
  const year = parsed ? Number(parsed[1]) : date?.getFullYear()
  const monthIndex = parsed ? Number(parsed[2]) - 1 : date?.getMonth()
  if (
    year === undefined ||
    monthIndex === undefined ||
    monthIndex < 0 ||
    monthIndex > 11 ||
    !Number.isInteger(offset)
  ) {
    throw new Error('Mês da fatura inválido.')
  }
  return monthString(year, monthIndex + offset)
}

export function currentInvoiceMonth(date: Date, closingDay: number): string {
  if (!Number.isInteger(closingDay) || closingDay < 1 || closingDay > 31) {
    throw new Error('Dia de fechamento inválido.')
  }
  return monthString(date.getFullYear(), date.getMonth() + (date.getDate() > closingDay ? 1 : 0))
}

export function parseCardStatus(value: string | undefined): CardStatus | null {
  const normalized = normalize(value ?? '')
  if (normalized === 'aberta') return 'Aberta'
  if (normalized === 'futura') return 'Futura'
  if (normalized === 'paga') return 'Paga'
  return null
}

export function monthKey(value: string | undefined): string | null {
  if (!value) return null
  const date = parseDate(value)
  if (!date) return null
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

function monthString(year: number, zeroBasedMonth: number): string {
  const date = new Date(Date.UTC(year, zeroBasedMonth, 1))
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}
