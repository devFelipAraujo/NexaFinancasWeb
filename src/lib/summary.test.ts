import { describe, expect, it } from 'vitest'
import { findSummaryValue } from './summary'

describe('findSummaryValue', () => {
  it('finds values by the item name after summary rows move', () => {
    const rows = [
      ['Seção', 'Item', 'Valor', 'Como ler'],
      ['Cartão', 'Limite disponível', '500', 'Total menos utilizado'],
      ['Resumo', 'Saldo real no Santander', '463', 'Saldo em conta'],
      ['Cartão', 'Fatura aberta do cartão (informativo)', '256', 'Não descontar do livre'],
      ['Resumo', 'Livre real', '213', 'Valor livre'],
      ['Resumo', 'Reserva (intocável)', '250', 'Não usar'],
      ['Resumo', 'Saldo do mês', '179,26', 'Número de papel'],
    ]

    expect(findSummaryValue(rows, 'Fatura aberta do cartão (informativo)')).toBe('256')
    expect(findSummaryValue(rows, 'Livre real')).toBe('213')
    expect(findSummaryValue(rows, 'Reserva (intocável)')).toBe('250')
    expect(findSummaryValue(rows, 'Saldo real no Santander')).toBe('463')
    expect(findSummaryValue(rows, 'Saldo do mês')).toBe('179,26')
  })
})
