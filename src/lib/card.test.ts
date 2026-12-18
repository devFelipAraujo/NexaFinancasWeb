import { describe, expect, it } from 'vitest'
import { advanceInvoiceMonth, buildCardInstallmentPlan, currentInvoiceMonth, effectiveCardRecords, invoiceMonthForPurchase, readCardRecords, summarizeCard } from './card'

describe('card invoice calculations', () => {
  it('uses the configured closing day and advances across year boundaries', () => {
    expect(invoiceMonthForPurchase('2026-12-16', 16)).toBe('2026-12')
    expect(invoiceMonthForPurchase('2026-12-17', 16)).toBe('2027-01')
    expect(advanceInvoiceMonth('2026-12', 1)).toBe('2027-01')
    expect(currentInvoiceMonth(new Date(2026, 11, 17), 16)).toBe('2027-01')
  })

  it('calculates open bill and used limit once per installment row', () => {
    const records = readCardRecords([
      ['Data', 'Descrição', 'Categoria', 'Total', 'Parcela', 'Parcelas', 'Valor Parcela', 'Mês', 'Fechamento', 'Vencimento', 'Status', 'Origem', 'Observação'],
      ['2026-12-01', 'Compra', 'Casa', '300', '1', '3', '100', '2026-12-01', '', '', 'Aberta', 'Manual', ''],
      ['2026-12-01', 'Compra', 'Casa', '300', '2', '3', '100', '2027-01-01', '', '', 'Futura', 'Manual', ''],
      ['2026-12-01', 'Compra', 'Casa', '300', '3', '3', '100', '2027-02-01', '', '', 'Paga', 'Manual', ''],
    ])
    expect(summarizeCard(records)).toEqual({ openInvoice: 100, usedLimit: 200 })
  })

  it('creates a current and future installment schedule using the configured close date', () => {
    expect(buildCardInstallmentPlan('2026-12-17', 300, 3, 16, '2026-12-18')).toEqual([
      { installment: 1, installments: 3, amount: 100, invoiceMonth: '2027-01', status: 'Aberta' },
      { installment: 2, installments: 3, amount: 100, invoiceMonth: '2027-02', status: 'Futura' },
      { installment: 3, installments: 3, amount: 100, invoiceMonth: '2027-03', status: 'Futura' },
    ])
  })

  it('treats a due future installment as open after the invoice month begins', () => {
    const records = readCardRecords([
      ['Data', 'Descrição', 'Categoria', 'Total', 'Parcela', 'Parcelas', 'Valor Parcela', 'Mês', 'Fechamento', 'Vencimento', 'Status', 'Origem', 'Observação'],
      ['2026-12-01', 'Compra', 'Casa', '300', '2', '3', '100', '2027-01-01', '', '', 'Futura', 'Manual', ''],
      ['2026-12-01', 'Compra paga', 'Casa', '100', '1', '1', '100', '2026-12-01', '', '', 'Paga', 'Manual', ''],
    ])

    expect(effectiveCardRecords(records, 16, '2026-12-17').map((record) => record.status)).toEqual([
      'Aberta',
      'Paga',
    ])
    expect(summarizeCard(effectiveCardRecords(records, 16, '2026-12-17'))).toEqual({
      openInvoice: 100,
      usedLimit: 100,
    })
  })
})
