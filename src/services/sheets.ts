import { SPREADSHEET_ID } from '../config'
import { parseCurrency, parseDate } from '../lib/parsing'
import { normalize } from '../lib/summary'
import { wishIdentity } from '../lib/wishChanges'
import { findFirstAvailableBlock, findFirstEmptyRow, findNextAppendRow } from '../lib/sheetRows'
import { calculateBalanceAdjustment, calculateBalanceDelta } from '../lib/accounting'
import { buildFuelingWriteRanges, formatQuantity } from '../lib/fuelings'
import {
  buildCardInstallmentPlan,
  currentInvoiceMonth,
  monthKey,
  type CardStatus,
} from '../lib/card'
import { localDateKey } from '../lib/notifications'
import { AuthenticationRequiredError, getAccessToken, refreshAccessToken } from './googleAuth'

export type SheetRows = string[][]

export interface SpreadsheetData {
  summary: SheetRows
  entries: SheetRows
  expenses: SheetRows
  wishes: SheetRows
  months: SheetRows
  abastecimentos: SheetRows
  card: SheetRows
}

export type LiveSpreadsheetData = SpreadsheetData

export type TransactionKind = 'income' | 'expense'

export interface TransactionDraft {
  date: string
  description: string
  category: string
  amount: number
  method: string
  settled: boolean
  observation: string
}

export interface TransactionWriteResult {
  rowNumber: number
  balanceUpdated: boolean
  balanceError?: string
}

export interface FuelingDraft {
  date: string
  odometerKm: number | null
  liters: number | null
  total: number
  station: string
  paymentMethod: ExpensePayment
  observation: string
}

export interface FuelingWriteResult {
  fuelingRow: number
  expenseRow: number | null
  fuelingSaved: boolean
  expenseSaved: boolean
  balanceUpdated: boolean
  clearForm: boolean
  error?: string
}

export interface WishDraft {
  date: string
  description: string
  amount: number
  location: string
  category: string
  observation: string
}

export interface CardPurchaseDraft {
  date: string
  description: string
  category: string
  total: number
  installments: number
  observation: string
}

export interface CardPurchaseResult {
  firstExpenseRow: number
  firstCardRow: number
  installments: number
}

export class SpreadsheetRateLimitError extends Error {
  constructor() {
    super('O Google Sheets recebeu muitas solicitações. Aguarde um pouco e tente novamente.')
    this.name = 'SpreadsheetRateLimitError'
  }
}

export type ExpensePayment = 'Pix' | 'Cartão de crédito' | 'Débito' | 'Dinheiro' | 'Transferência'

const spreadsheetRanges = [
    'Resumo!A:D',
    'Entradas!A:H',
    'Saídas!A:H',
    'Vontades!A:J',
    'Meses!A:E',
    'Abastecimentos!A:K',
    'Cartão!A:M',
]

export async function readSpreadsheet(signal?: AbortSignal): Promise<SpreadsheetData> {
  const [summary, entries, expenses, wishes, months, abastecimentos, card] = await readRanges(spreadsheetRanges, signal)
  return { summary, entries, expenses, wishes, months, abastecimentos, card }
}

export async function readLiveSpreadsheet(signal?: AbortSignal): Promise<LiveSpreadsheetData> {
  return readSpreadsheet(signal)
}

export async function createFueling(draft: FuelingDraft): Promise<FuelingWriteResult> {
  validateFuelingDraft(draft)
  const [headers, firstColumn] = await readRanges([
    'Abastecimentos!A1:K1',
    'Abastecimentos!A2:A201',
  ])
  assertFuelingHeaders(headers[0] ?? [])
  const fuelingRow = findNextAppendRow(firstColumn, 2, 201)
  if (fuelingRow === null) {
    throw new Error('A aba Abastecimentos está cheia: não há linha vazia entre 2 e 201.')
  }

  const fuelingUpdates = buildFuelingWriteRanges(fuelingRow, draft)
  try {
    await batchUpdateValues(fuelingUpdates)
  } catch (cause) {
    return {
      fuelingRow,
      expenseRow: null,
      fuelingSaved: false,
      expenseSaved: false,
      balanceUpdated: false,
      clearForm: false,
      error: `A gravação em Abastecimentos não foi confirmada e Saídas não foi alterada. Confira a linha ${fuelingRow} antes de tentar novamente; ${safeErrorMessage(cause)}.`,
    }
  }

  const description = draft.station.trim() ? `Gasolina — ${draft.station.trim()}` : 'Gasolina'
  const noteDetails = [
    'Origem: aba Abastecimentos',
    draft.liters === null ? '' : `Litros: ${formatQuantity(draft.liters)} L`,
    draft.odometerKm === null ? '' : `Odômetro: ${formatQuantity(draft.odometerKm)} km`,
    draft.observation.trim(),
  ].filter(Boolean).join(' | ')

  try {
    const expense = await createTransaction('expense', {
      date: draft.date,
      description,
      category: 'Transporte',
      amount: draft.total,
      method: draft.paymentMethod,
      settled: draft.paymentMethod !== 'Cartão de crédito',
      observation: noteDetails,
    }, 'Abastecimentos')
    return {
      fuelingRow,
      expenseRow: expense.rowNumber,
      fuelingSaved: true,
      expenseSaved: true,
      balanceUpdated: expense.balanceUpdated,
      clearForm: true,
      error: expense.balanceError,
    }
  } catch (cause) {
    return {
      fuelingRow,
      expenseRow: null,
      fuelingSaved: true,
      expenseSaved: false,
      balanceUpdated: false,
      clearForm: false,
      error: `Abastecimentos foi salvo na linha ${fuelingRow}, mas Saídas e Cartão não foram confirmadas. Confira as abas antes de repetir para evitar duplicidade. ${safeErrorMessage(cause)}`,
    }
  }
}

export async function createTransaction(
  kind: TransactionKind,
  draft: TransactionDraft,
  cardOrigin: 'Saídas' | 'Abastecimentos' | 'Manual' | 'App' = 'Saídas',
): Promise<TransactionWriteResult> {
  validateTransactionDraft(draft)
  const sheetName = kind === 'income' ? 'Entradas' : 'Saídas'
  const expectedHeaders = kind === 'income'
    ? ['Data', 'Descrição', 'Categoria', 'Valor (R$)', 'Forma de recebimento', 'Recebido?', 'Observação', 'Mês (auto)']
    : ['Data', 'Descrição', 'Categoria', 'Valor (R$)', 'Forma de pagamento', 'Pago?', 'Observação', 'Mês (auto)']
  const balanceDelta = calculateBalanceDelta(kind, draft.amount, draft.settled)
  const isCardPurchase = kind === 'expense' && draft.method === 'Cartão de crédito'
  if (isCardPurchase && draft.settled) {
    throw new Error('Uma compra no cartão sempre nasce como não paga; pague-a pela tela Cartão.')
  }
  const reference = isCardPurchase ? createCardReference() : null
  const cardMarker = reference ? cardReferenceMarker(reference, 1, 1) : ''
  const ranges = [
    `${sheetName}!A1:H1`,
    `${sheetName}!B2:B`,
    'Resumo!A:D',
    ...(isCardPurchase ? ['Cartão!A1:M1', 'Cartão!B2:B201'] : []),
  ]
  const [headers, column, summary, cardHeaders, cardColumn] = await readRanges(ranges)
  assertTransactionHeaders(headers[0] ?? [], expectedHeaders, sheetName)
  const rowNumber = findFirstEmptyRow(column, 2)
  if (rowNumber === null) throw new Error(`Não foi possível localizar uma linha vazia na aba ${sheetName}.`)

  const updates: Array<{ range: string; values: (string | number)[][] }> = [{
    range: `${sheetName}!A${rowNumber}:G${rowNumber}`,
    values: [transactionValues({
      ...draft,
      observation: [draft.observation.trim(), cardMarker].filter(Boolean).join(' | '),
    })],
  }]
  const balanceUpdate = buildBalanceUpdate(summary, balanceDelta)
  if (balanceUpdate) updates.push(balanceUpdate)
  if (isCardPurchase) {
    assertCardHeaders(cardHeaders?.[0] ?? [])
    const cardRow = findFirstEmptyRow(cardColumn ?? [], 2, 201)
    if (cardRow === null) throw new Error('A aba Cartão está cheia entre as linhas 2 e 201.')
    const planned = buildCardInstallmentPlan(draft.date, draft.amount, 1, getClosingDay(summary), localDateKey())[0]
    updates.push(...buildCardWriteRanges(cardRow, {
      date: draft.date,
      description: draft.description,
      category: draft.category,
      total: draft.amount,
      installment: 1,
      installments: 1,
      invoiceMonth: planned.invoiceMonth,
      status: planned.status,
      origin: cardOrigin,
      observation: draft.observation,
      reference: reference ?? '',
    }))
  }
  await batchUpdateValues(updates)
  return { rowNumber, balanceUpdated: balanceDelta !== 0 }
}

export async function createCardPurchase(draft: CardPurchaseDraft): Promise<CardPurchaseResult> {
  validateCardPurchaseDraft(draft)
  const [expenseHeaders, expenseColumn, summary, cardHeaders, cardColumn] = await readRanges([
    'Saídas!A1:H1',
    'Saídas!B2:B',
    'Resumo!A:D',
    'Cartão!A1:M1',
    'Cartão!B2:B201',
  ])
  assertTransactionHeaders(expenseHeaders[0] ?? [], [
    'Data', 'Descrição', 'Categoria', 'Valor (R$)', 'Forma de pagamento', 'Pago?', 'Observação', 'Mês (auto)',
  ], 'Saídas')
  assertCardHeaders(cardHeaders[0] ?? [])
  const firstExpenseRow = findFirstAvailableBlock(
    expenseColumn,
    2,
    Math.max(10000, expenseColumn.length + draft.installments + 1),
    draft.installments,
  )
  const firstCardRow = findFirstAvailableBlock(cardColumn, 2, 201, draft.installments)
  if (firstExpenseRow === null) throw new Error('Não foi possível localizar uma linha vazia em Saídas.')
  if (firstCardRow === null) {
    throw new Error(`A aba Cartão não tem ${draft.installments} linhas vazias disponíveis.`)
  }

  const closingDay = getClosingDay(summary)
  const plan = buildCardInstallmentPlan(draft.date, draft.total, draft.installments, closingDay, localDateKey())
  const reference = createCardReference()
  const updates: Array<{ range: string; values: (string | number)[][] }> = []

  for (const planned of plan) {
    const index = planned.installment - 1
    const { installment, invoiceMonth, status } = planned
    const marker = cardReferenceMarker(reference, installment, draft.installments)
    const installmentDraft: TransactionDraft = {
      date: draft.date,
      description: `${draft.description.trim()} (${installment}/${draft.installments})`,
      category: draft.category,
      amount: roundCurrency(planned.amount),
      method: 'Cartão de crédito',
      settled: false,
      observation: [draft.observation.trim(), marker].filter(Boolean).join(' | '),
    }
    updates.push({
      range: `Saídas!A${firstExpenseRow + index}:G${firstExpenseRow + index}`,
      values: [transactionValues(installmentDraft)],
    })
    updates.push(...buildCardWriteRanges(firstCardRow + index, {
      date: draft.date,
      description: draft.description.trim(),
      category: draft.category,
      total: draft.total,
      installment,
      installments: draft.installments,
      invoiceMonth,
      status,
      origin: 'Manual',
      observation: [draft.observation.trim(), marker].filter(Boolean).join(' | '),
      reference,
    }))
  }
  await batchUpdateValues(updates)
  return { firstExpenseRow, firstCardRow, installments: draft.installments }
}

export async function payCardInvoice(invoiceMonth: string): Promise<{ total: number; items: number }> {
  const [cardHeaders, cardRows, expenseHeaders, expenseRows, summary] = await readRanges([
    'Cartão!A1:M1',
    'Cartão!A:M',
    'Saídas!A1:H1',
    'Saídas!A:G',
    'Resumo!A:D',
  ])
  assertCardHeaders(cardHeaders[0] ?? [])
  assertTransactionHeaders(expenseHeaders[0] ?? [], [
    'Data', 'Descrição', 'Categoria', 'Valor (R$)', 'Forma de pagamento', 'Pago?', 'Observação', 'Mês (auto)',
  ], 'Saídas')
  const today = parseDate(localDateKey())
  if (!today) throw new Error('Não foi possível determinar a data atual para identificar a fatura vigente.')
  const currentMonth = currentInvoiceMonth(today, getClosingDay(summary))
  const openRows = cardRows.slice(1).flatMap((row, index) => {
    const rowMonth = monthKey(row[7])
    const status = normalize(row[10] ?? '')
    const isCurrentOpen = status === normalize('Aberta') ||
      (status === normalize('Futura') && rowMonth !== null && rowMonth <= currentMonth)
    if (rowMonth !== invoiceMonth || !isCurrentOpen) return []
    const savedInstallment = parseCurrency(row[6])
    const purchaseTotal = parseCurrency(row[3])
    const installmentCount = Number(row[5])
    const amount = savedInstallment ?? (
      purchaseTotal !== null && installmentCount > 0 ? purchaseTotal / installmentCount : null
    )
    if (amount === null || !Number.isFinite(amount) || amount <= 0) {
      throw new Error(`O valor da parcela na linha ${index + 2} da aba Cartão é inválido. Nenhuma fatura foi paga.`)
    }
    return [{ rowNumber: index + 2, row, amount: Math.round(amount * 100) / 100 }]
  })
  if (!openRows.length) throw new Error('Não há itens com status Aberta nesta fatura.')

  const expenseUpdates: Array<{ range: string; values: (string | number)[][] }> = []
  const matchedExpenseRows = new Set<number>()
  for (const cardRow of openRows) {
    const reference = extractCardReference(cardRow.row[12])
    const matches = expenseRows.flatMap((row, index) => {
      if (index === 0 || matchedExpenseRows.has(index)) return []
      const isUnpaidCardExpense =
        normalize(row[4] ?? '') === normalize('Cartão de crédito') &&
        normalize(row[5] ?? '') !== normalize('Sim')
      const sameInstallmentAmount =
        Math.round((parseCurrency(row[3]) ?? Number.NaN) * 100) === Math.round(cardRow.amount * 100)
      const matchesReference = reference
        ? row[6]?.includes(reference) === true && sameInstallmentAmount
        : isUnpaidCardExpense &&
          sameSheetDate(row[0], cardRow.row[0]) &&
          normalize(row[1] ?? '') === normalize(cardRow.row[1] ?? '') &&
          sameInstallmentAmount
      return isUnpaidCardExpense && matchesReference ? [index] : []
    })
    if (matches.length !== 1) {
      throw new Error(`O vínculo da parcela “${cardRow.row[1] ?? ''}” está ausente ou ambíguo em Saídas. Corrija antes de pagar; nenhum item foi marcado como pago.`)
    }
    const expenseIndex = matches[0]
    matchedExpenseRows.add(expenseIndex)
    const expense = expenseRows[expenseIndex]
    if (
      normalize(expense[4] ?? '') !== normalize('Cartão de crédito') ||
      normalize(expense[5] ?? '') === normalize('Sim')
    ) {
      throw new Error(`O gasto vinculado a “${cardRow.row[1] ?? ''}” não está pendente no cartão. Nenhum item foi marcado como pago.`)
    }
    expenseUpdates.push({
      range: `Saídas!F${expenseIndex + 1}`,
      values: [['Sim']],
    })
  }

  const total = openRows.reduce((sum, row) => sum + row.amount, 0)
  const balanceUpdate = buildBalanceUpdate(summary, -total)
  const updates: Array<{ range: string; values: (string | number)[][] }> = [
    ...expenseUpdates,
    ...openRows.map(({ rowNumber }) => ({
      range: `Cartão!K${rowNumber}`,
      values: [['Paga']],
    })),
  ]
  if (balanceUpdate) updates.push(balanceUpdate)

  const payableIndex = summary.findIndex((row) =>
    normalize(row[1] ?? '') === normalize('Fatura do cartão (a pagar)'),
  )
  const payable = payableIndex < 0 ? null : parseCurrency(summary[payableIndex][2])
  if (payable !== null && payable > 0) {
    updates.push({
      range: `Resumo!C${payableIndex + 1}`,
      values: [[Math.max(0, payable - total)]],
    })
  }
  await batchUpdateValues(updates)
  return { total, items: openRows.length }
}

async function updateLinkedCardPurchase(
  marker: string,
  draft: TransactionDraft,
  selectedValues: string[],
  expectedValues: string[],
): Promise<void> {
  const parsedMarker = parseCardReferenceMarker(marker)
  if (!parsedMarker) throw new Error('O vínculo da compra parcelada não é válido.')
  if (draft.settled !== isSettled(selectedValues[5])) {
    throw new Error('O status de pagamento de compras no cartão só pode ser alterado ao pagar a fatura.')
  }
  const [cardHeaders, cardRows, expenseHeaders, expenseRows, summary] = await readRanges([
    'Cartão!A1:M1',
    'Cartão!A:M',
    'Saídas!A1:H1',
    'Saídas!A:G',
    'Resumo!A:D',
  ])
  assertCardHeaders(cardHeaders[0] ?? [])
  assertTransactionHeaders(expenseHeaders[0] ?? [], [
    'Data', 'Descrição', 'Categoria', 'Valor (R$)', 'Forma de pagamento', 'Pago?', 'Observação', 'Mês (auto)',
  ], 'Saídas')
  const links = findCardPurchaseRows(cardRows, expenseRows, parsedMarker.reference)
  const selectedExpenseRow = links.expenses.find(({ row }) => row[6]?.includes(marker))
  if (!selectedExpenseRow) throw new Error('O gasto vinculado à compra não foi encontrado.')
  assertTransactionUnchanged(selectedExpenseRow.row, expectedValues)
  assertCompleteCardPurchase(links, parsedMarker.installments)

  const savedTotal = parseCurrency(links.cards[0].row[3])
  if (savedTotal === null || links.cards.some(({ row }) => parseCurrency(row[3]) !== savedTotal)) {
    throw new Error('O total da compra no cartão está inconsistente na planilha. Corrija antes de editar.')
  }
  const oldVisibleAmount = parseCurrency(selectedExpenseRow.row[3])
  if (oldVisibleAmount === null) throw new Error('O valor da parcela atual não é válido.')
  const amountChanged = Math.round(oldVisibleAmount * 100) !== Math.round(draft.amount * 100)
  const nextTotal = amountChanged
    ? Math.round(draft.amount * parsedMarker.installments * 100) / 100
    : savedTotal
  const closingDay = getClosingDay(summary)
  const plan = buildCardInstallmentPlan(draft.date, nextTotal, parsedMarker.installments, closingDay, localDateKey())
  const planByInstallment = new Map(plan.map((item) => [item.installment, item]))
  const oldPaidTotal = links.expenses.reduce((total, { row }) =>
    isSettled(row[5]) ? total + (parseCurrency(row[3]) ?? 0) : total,
  0)
  let newPaidTotal = 0
  const updates: Array<{ range: string; values: (string | number)[][] }> = []

  links.expenses.forEach(({ rowNumber, row }) => {
    const part = parseCardReferenceMarker(extractCardReference(row[6]) ?? '')
    if (!part) throw new Error('Uma parcela vinculada está sem identificação válida.')
    const settled = isSettled(row[5])
    const planned = planByInstallment.get(part.installment)
    if (!planned) throw new Error('A parcela vinculada está fora do plano de compra.')
    const installmentAmount = roundCurrency(planned.amount)
    if (settled) newPaidTotal += installmentAmount
    const expenseDraft: TransactionDraft = {
      date: draft.date,
      description: part.installments > 1 ? `${draft.description.trim()} (${part.installment}/${part.installments})` : draft.description.trim(),
      category: draft.category,
      amount: installmentAmount,
      method: 'Cartão de crédito',
      settled,
      observation: [draft.observation.trim(), markerForPart(parsedMarker.reference, part.installment, part.installments)].filter(Boolean).join(' | '),
    }
    updates.push({
      range: `Saídas!A${rowNumber}:G${rowNumber}`,
      values: [transactionValues(expenseDraft)],
    })
  })

  links.cards.forEach(({ rowNumber, row }) => {
    const installment = Number(row[4])
    const planned = planByInstallment.get(installment)
    if (!planned) throw new Error('A parcela no Cartão está fora do plano de compra.')
    const status = normalize(row[10] ?? '') === normalize('Paga')
      ? 'Paga'
      : planned.status
    updates.push(...buildCardWriteRanges(rowNumber, {
      date: draft.date,
      description: draft.description.trim(),
      category: draft.category,
      total: nextTotal,
      installment,
      installments: parsedMarker.installments,
      invoiceMonth: planned.invoiceMonth,
      status,
      origin: row[11] ?? 'Manual',
      observation: [draft.observation.trim(), markerForPart(parsedMarker.reference, installment, parsedMarker.installments)].filter(Boolean).join(' | '),
      reference: parsedMarker.reference,
    }))
  })
  const balanceUpdate = buildBalanceUpdate(summary, oldPaidTotal - newPaidTotal)
  if (balanceUpdate) updates.push(balanceUpdate)
  await batchUpdateValues(updates)
}

async function deleteLinkedCardPurchase(
  marker: string,
  expectedValues: string[],
): Promise<void> {
  const parsedMarker = parseCardReferenceMarker(marker)
  if (!parsedMarker) throw new Error('O vínculo da compra parcelada não é válido.')
  const [cardHeaders, cardRows, expenseHeaders, expenseRows, summary] = await readRanges([
    'Cartão!A1:M1',
    'Cartão!A:M',
    'Saídas!A1:H1',
    'Saídas!A:G',
    'Resumo!A:D',
  ])
  assertCardHeaders(cardHeaders[0] ?? [])
  assertTransactionHeaders(expenseHeaders[0] ?? [], [
    'Data', 'Descrição', 'Categoria', 'Valor (R$)', 'Forma de pagamento', 'Pago?', 'Observação', 'Mês (auto)',
  ], 'Saídas')
  const links = findCardPurchaseRows(cardRows, expenseRows, parsedMarker.reference)
  const selectedExpenseRow = links.expenses.find(({ row }) => row[6]?.includes(marker))
  if (!selectedExpenseRow) throw new Error('O gasto vinculado à compra não foi encontrado.')
  assertTransactionUnchanged(selectedExpenseRow.row, expectedValues)
  assertCompleteCardPurchase(links, parsedMarker.installments)

  const paidTotal = links.expenses.reduce((total, { row }) =>
    isSettled(row[5]) ? total + (parseCurrency(row[3]) ?? 0) : total,
  0)
  const updates: Array<{ range: string; values: (string | number)[][] }> = [
    ...links.expenses.map(({ rowNumber }) => ({
      range: `Saídas!A${rowNumber}:G${rowNumber}`,
      values: [['', '', '', '', '', '', '']],
    })),
    ...links.cards.flatMap(({ rowNumber }) => [
      { range: `Cartão!A${rowNumber}:F${rowNumber}`, values: [['', '', '', '', '', '']] },
      { range: `Cartão!H${rowNumber}`, values: [['']] },
      { range: `Cartão!K${rowNumber}:M${rowNumber}`, values: [['', '', '']] },
    ]),
  ]
  const balanceUpdate = buildBalanceUpdate(summary, paidTotal)
  if (balanceUpdate) updates.push(balanceUpdate)
  await batchUpdateValues(updates)
}

function findCardPurchaseRows(cardRows: SheetRows, expenseRows: SheetRows, reference: string) {
  const prefix = `NexaCardRef=${reference}:`.toLocaleLowerCase('en-US')
  const cards = cardRows.flatMap((row, index) =>
    index > 0 && (row[12] ?? '').toLocaleLowerCase('en-US').includes(prefix)
      ? [{ rowNumber: index + 1, row }]
      : [],
  )
  const expenses = expenseRows.flatMap((row, index) =>
    index > 0 && (row[6] ?? '').toLocaleLowerCase('en-US').includes(prefix)
      ? [{ rowNumber: index + 1, row }]
      : [],
  )
  return { cards, expenses }
}

function sameSheetDate(leftValue: string | undefined, rightValue: string | undefined): boolean {
  const left = parseDate(leftValue)
  const right = parseDate(rightValue)
  return Boolean(
    left &&
    right &&
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate(),
  )
}

function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function assertCompleteCardPurchase(
  links: ReturnType<typeof findCardPurchaseRows>,
  installments: number,
): void {
  if (links.cards.length !== installments || links.expenses.length !== installments) {
    throw new Error('Nem todas as parcelas vinculadas foram encontradas. Nenhuma alteração foi gravada.')
  }
  const parts = links.cards.map(({ row }) => Number(row[4])).sort((left, right) => left - right)
  if (parts.some((part, index) => part !== index + 1)) {
    throw new Error('As parcelas da compra estão incompletas ou duplicadas na aba Cartão.')
  }
  const expenseParts = links.expenses.map(({ row }) => {
    const marker = parseCardReferenceMarker(extractCardReference(row[6]) ?? '')
    return marker?.installment ?? 0
  }).sort((left, right) => left - right)
  if (expenseParts.some((part, index) => part !== index + 1)) {
    throw new Error('As parcelas vinculadas em Saídas estão incompletas ou duplicadas.')
  }
}

export async function updateTransaction(
  kind: TransactionKind,
  rowNumber: number,
  expectedValues: string[],
  draft: TransactionDraft,
): Promise<void> {
  const sheetName = kind === 'income' ? 'Entradas' : 'Saídas'
  const expectedHeaders = kind === 'income'
    ? ['Data', 'Descrição', 'Categoria', 'Valor (R$)', 'Forma de recebimento', 'Recebido?', 'Observação', 'Mês (auto)']
    : ['Data', 'Descrição', 'Categoria', 'Valor (R$)', 'Forma de pagamento', 'Pago?', 'Observação', 'Mês (auto)']
  validateTransactionDraft(draft)
  const [headers, rows, summary] = await readRanges([
    `${sheetName}!A1:H1`,
    `${sheetName}!A${rowNumber}:G${rowNumber}`,
    'Resumo!A:D',
  ])
  assertTransactionHeaders(headers[0] ?? [], expectedHeaders, sheetName)
  const currentValues = rows[0] ?? []
  assertTransactionUnchanged(currentValues, expectedValues)

  const oldAmount = parseCurrency(currentValues[3])
  if (oldAmount === null || oldAmount <= 0) {
    throw new Error('O valor atual do lançamento não é válido. Corrija-o na planilha antes de editar.')
  }
  if (kind === 'expense' && (
    normalize(currentValues[4] ?? '') === normalize('Cartão de crédito') ||
    normalize(draft.method) === normalize('Cartão de crédito')
  )) {
    const marker = extractCardReference(currentValues[6])
    if (!marker || normalize(draft.method) !== normalize('Cartão de crédito')) {
      throw new Error('Compras no cartão devem ser alteradas pela compra vinculada; não mude sua forma de pagamento neste formulário.')
    }
    await updateLinkedCardPurchase(marker, draft, currentValues, expectedValues)
    return
  }
  const balanceDelta = calculateBalanceAdjustment(
    kind,
    oldAmount,
    isSettled(currentValues[5]),
    draft.amount,
    draft.settled,
  )
  const updates: Array<{ range: string; values: (string | number)[][] }> = [{
    range: `${sheetName}!A${rowNumber}:G${rowNumber}`,
    values: [transactionValues(draft)],
  }]
  const balanceUpdate = buildBalanceUpdate(summary, balanceDelta)
  if (balanceUpdate) updates.push(balanceUpdate)
  await batchUpdateValues(updates)
}

export async function deleteTransaction(
  kind: TransactionKind,
  rowNumber: number,
  expectedValues: string[],
): Promise<void> {
  const sheetName = kind === 'income' ? 'Entradas' : 'Saídas'
  const expectedHeaders = kind === 'income'
    ? ['Data', 'Descrição', 'Categoria', 'Valor (R$)', 'Forma de recebimento', 'Recebido?', 'Observação', 'Mês (auto)']
    : ['Data', 'Descrição', 'Categoria', 'Valor (R$)', 'Forma de pagamento', 'Pago?', 'Observação', 'Mês (auto)']
  const [headers, rows, summary] = await readRanges([
    `${sheetName}!A1:H1`,
    `${sheetName}!A${rowNumber}:G${rowNumber}`,
    'Resumo!A:D',
  ])
  assertTransactionHeaders(headers[0] ?? [], expectedHeaders, sheetName)
  const currentValues = rows[0] ?? []
  assertTransactionUnchanged(currentValues, expectedValues)

  const amount = parseCurrency(currentValues[3])
  if (amount === null || amount <= 0) {
    throw new Error('O valor atual do lançamento não é válido. Corrija-o na planilha antes de excluir.')
  }
  if (kind === 'expense' && normalize(currentValues[4] ?? '') === normalize('Cartão de crédito')) {
    const marker = extractCardReference(currentValues[6])
    if (!marker) {
      throw new Error('Este gasto no cartão não tem vínculo seguro com a aba Cartão e não pode ser excluído pelo app.')
    }
    await deleteLinkedCardPurchase(marker, expectedValues)
    return
  }
  const balanceDelta = -calculateBalanceDelta(kind, amount, isSettled(currentValues[5]))
  const updates: Array<{ range: string; values: (string | number)[][] }> = [{
    range: `${sheetName}!A${rowNumber}:G${rowNumber}`,
    values: [['', '', '', '', '', '', '']],
  }]
  const balanceUpdate = buildBalanceUpdate(summary, balanceDelta)
  if (balanceUpdate) updates.push(balanceUpdate)
  await batchUpdateValues(updates)
}

export async function createWish(draft: WishDraft): Promise<number> {
  const column = await readRange('Vontades!B2:B101')
  const rowNumber = findFirstEmptyRow(column, 2, 101)
  if (rowNumber === null) {
    throw new Error('A lista de vontades está cheia. Nenhuma linha disponível entre 2 e 101.')
  }
  await updateValues(`Vontades!A${rowNumber}:F${rowNumber}`, [[
    draft.date,
    draft.description,
    draft.amount,
    draft.location,
    draft.category,
    'Pendente',
  ]])
  await updateValues(`Vontades!I${rowNumber}`, [['Não']])
  return rowNumber
}

export async function rejectWish(rowNumber: number, expectedIdentity: string): Promise<void> {
  const rows = await readRange('Vontades!A:J')
  const current = rows[rowNumber - 1]
  assertPendingWish(current, expectedIdentity)
  await updateValues(`Vontades!F${rowNumber}`, [['Não aprovado']])
}

export async function approveWish(
  rowNumber: number,
  expectedIdentity: string,
  payment: ExpensePayment,
): Promise<number> {
  const isCreditCard = payment === 'Cartão de crédito'
  const ranges = ['Vontades!A:J', 'Saídas!B2:B', 'Resumo!A:D']
  if (isCreditCard) ranges.push('Cartão!A1:M1', 'Cartão!B2:B201')
  const [wishes, expenses, summary, cardHeaders, cardColumn] = await readRanges(ranges)
  const wish = wishes[rowNumber - 1]
  assertPendingWish(wish, expectedIdentity)
  const amount = parseCurrency(wish[2])
  if (amount === null || amount <= 0) {
    throw new Error('O valor desta vontade é inválido; corrija a planilha antes de aprovar.')
  }

  const expenseRow = findFirstEmptyRow(expenses, 2)
  if (expenseRow === null) throw new Error('Não foi possível localizar uma linha vazia em Saídas.')
  const reference = isCreditCard ? createCardReference() : ''
  const marker = isCreditCard ? cardReferenceMarker(reference, 1, 1) : ''
  const data: Array<{ range: string; values: (string | number)[][] }> = [
    {
      range: `Saídas!A${expenseRow}:G${expenseRow}`,
      values: [[
        wish[0] ?? '',
        wish[1],
        wish[4] ?? 'Outros',
        amount,
        payment,
        isCreditCard ? 'Não' : 'Sim',
        [wish[9] ?? '', marker].filter(Boolean).join(' | '),
      ]],
    },
    { range: `Vontades!F${rowNumber}`, values: [['Aprovado']] },
    { range: `Vontades!I${rowNumber}`, values: [['Sim']] },
  ]

  if (isCreditCard) {
    assertCardHeaders(cardHeaders?.[0] ?? [])
    const cardRow = findFirstEmptyRow(cardColumn ?? [], 2, 201)
    if (cardRow === null) throw new Error('A aba Cartão está cheia entre as linhas 2 e 201.')
    const planned = buildCardInstallmentPlan(
      wish[0] ?? '',
      amount,
      1,
      getClosingDay(summary),
      localDateKey(),
    )[0]
    data.push(...buildCardWriteRanges(cardRow, {
      date: wish[0] ?? '',
      description: wish[1] ?? '',
      category: wish[4] ?? 'Outros',
      total: amount,
      installment: 1,
      installments: 1,
      invoiceMonth: planned.invoiceMonth,
      status: planned.status,
      origin: 'App',
      observation: [wish[9] ?? '', marker].filter(Boolean).join(' | '),
      reference,
    }))
  } else {
    const balanceIndex = summary.findIndex((row) => normalize(row[1] ?? '') === normalize('Saldo real no Santander'))
    if (balanceIndex < 0) {
      throw new Error('Não encontrei “Saldo real no Santander” na aba Resumo; nada foi gravado.')
    }
    const balance = parseCurrency(summary[balanceIndex][2])
    if (balance === null) {
      throw new Error('O saldo real no Santander não é um valor válido; nada foi gravado.')
    }
    data.push({ range: `Resumo!C${balanceIndex + 1}`, values: [[balance - amount]] })
  }

  await batchUpdateValues(data)
  return expenseRow
}

async function readRange(range: string, signal?: AbortSignal): Promise<SheetRows> {
  const [values] = await readRanges([range], signal)
  return values ?? []
}

async function readRanges(ranges: string[], signal?: AbortSignal): Promise<SheetRows[]> {
  const parameters = new URLSearchParams()
  ranges.forEach((range) => parameters.append('ranges', range))
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}/values:batchGet?${parameters.toString()}`
  let token = await getAccessToken()

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response: Response
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new Error('Sem conexão com a internet. Confira sua rede e tente atualizar novamente.')
    }

    if (response.status === 401 && attempt === 0) {
      token = await refreshAccessToken()
      continue
    }
    if (response.status === 401) throw new AuthenticationRequiredError()
    if (response.status === 429) throw new SpreadsheetRateLimitError()
    if (response.status === 403) {
      throw new Error('A planilha não está acessível. Confirme se a conta Google tem permissão e se a API Sheets está ativada.')
    }
    if (response.status === 404) {
      throw new Error('A planilha “Finanças do Felipe” não foi encontrada. Confira o ID configurado.')
    }
    if (response.status === 400) {
      throw new Error('Não foi possível ler uma das abas solicitadas. Confirme se Abastecimentos e as demais abas existem.')
    }
    if (!response.ok) {
      throw new Error(`Não foi possível ler a planilha (erro ${response.status}). Tente novamente.`)
    }

    const result = (await response.json()) as { valueRanges?: Array<{ values?: unknown[][] }> }
    return ranges.map((_, index) =>
      (result.valueRanges?.[index]?.values ?? []).map((row) => row.map((cell) => String(cell ?? ''))),
    )
  }

  throw new Error('Não foi possível renovar a sessão do Google.')
}

async function updateValues(range: string, values: (string | number)[][]): Promise<void> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`
  await sendWrite(url, { range, majorDimension: 'ROWS', values })
}

async function batchUpdateValues(data: Array<{ range: string; values: (string | number)[][] }>): Promise<void> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}/values:batchUpdate`
  await sendWrite(url, { valueInputOption: 'USER_ENTERED', data }, 'POST')
}

async function sendWrite(url: string, body: unknown, method: 'PUT' | 'POST' = 'PUT'): Promise<void> {
  let token = await getAccessToken()
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response: Response
    try {
      response = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    } catch {
      throw new Error('Sem conexão com a internet. A planilha não foi atualizada; tente novamente.')
    }

    if (response.status === 401 && attempt === 0) {
      token = await refreshAccessToken()
      continue
    }
    if (response.status === 401) throw new AuthenticationRequiredError()
    if (response.status === 403) throw new Error('Sem permissão para editar esta planilha com a conta conectada.')
    if (response.status === 429) throw new Error('O Google Sheets recebeu muitas solicitações. Aguarde e tente novamente.')
    if (!response.ok) throw new Error(`O Google Sheets não aceitou a alteração (erro ${response.status}).`)
    return
  }
}

function assertPendingWish(row: string[] | undefined, expectedIdentity: string): asserts row is string[] {
  if (!row || wishIdentity(row) !== expectedIdentity) {
    throw new Error('Esta vontade mudou na planilha. Atualize a página antes de tentar novamente.')
  }
  if (normalize(row[5] ?? '') !== normalize('Pendente')) {
    throw new Error('Esta vontade não está mais pendente. Atualize a lista para ver o status atual.')
  }
}

function assertTransactionHeaders(actual: string[], expected: string[], sheetName: string): void {
  const matches = expected.every((header, index) => normalize(actual[index] ?? '') === normalize(header))
  if (!matches) {
    throw new Error(`A estrutura da aba ${sheetName} não corresponde aos campos esperados. Nenhum lançamento foi gravado.`)
  }
}

function assertCardHeaders(actual: string[]): void {
  const expected = [
    'Data da compra',
    'Descrição',
    'Categoria',
    'Valor total da compra (R$)',
    'Parcela atual',
    'Total de parcelas',
    'Valor da parcela (auto)',
    'Mês da fatura',
    'Fechamento (auto)',
    'Vencimento (auto)',
    'Status',
    'Origem',
    'Observação',
  ]
  if (!expected.every((header, index) => normalize(actual[index] ?? '') === normalize(header))) {
    throw new Error('A estrutura da aba Cartão não corresponde aos campos esperados. Nenhum dado foi gravado.')
  }
}

function buildCardWriteRanges(
  rowNumber: number,
  record: {
    date: string
    description: string
    category: string
    total: number
    installment: number
    installments: number
    invoiceMonth: string
    status: CardStatus
    origin: string
    observation: string
    reference: string
  },
): Array<{ range: string; values: (string | number)[][] }> {
  return [
    {
      range: `Cartão!A${rowNumber}:F${rowNumber}`,
      values: [[record.date, record.description.trim(), record.category, record.total, record.installment, record.installments]],
    },
    { range: `Cartão!H${rowNumber}`, values: [[`${record.invoiceMonth}-01`]] },
    {
      range: `Cartão!K${rowNumber}:M${rowNumber}`,
      values: [[record.status, record.origin, record.observation]],
    },
  ]
}

function getClosingDay(summary: SheetRows): number {
  const value = findSummaryCell(summary, 'Dia de fechamento da fatura')
  const day = value === null ? null : parseCurrency(value)
  if (day === null || !Number.isInteger(day) || day < 1 || day > 31) {
    throw new Error('Configure um dia de fechamento válido em Resumo antes de cadastrar compras no cartão.')
  }
  return day
}

function findSummaryCell(rows: SheetRows, label: string): string | null {
  const row = rows.find((candidate) => normalize(candidate[1] ?? '') === normalize(label))
  return row?.[2]?.trim() || null
}

function createCardReference(): string {
  const randomPart = Math.random().toString(36).slice(2, 10)
  return `${Date.now().toString(36)}${randomPart}`
}

function cardReferenceMarker(reference: string, installment: number, installments: number): string {
  return `NexaCardRef=${reference}:${installment}/${installments}`
}

function markerForPart(reference: string, installment: number, installments: number): string {
  return cardReferenceMarker(reference, installment, installments)
}

function parseCardReferenceMarker(marker: string): { reference: string; installment: number; installments: number } | null {
  const match = marker.match(/^NexaCardRef=([a-z0-9]+):(\d+)\/(\d+)$/i)
  if (!match) return null
  const installment = Number(match[2])
  const installments = Number(match[3])
  if (installments < 1 || installment < 1 || installment > installments) return null
  return { reference: match[1], installment, installments }
}

function extractCardReference(observation: string | undefined): string | null {
  return observation?.match(/NexaCardRef=[a-z0-9]+:\d+\/\d+/i)?.[0] ?? null
}

function validateCardPurchaseDraft(draft: CardPurchaseDraft): void {
  validateTransactionDraft({
    date: draft.date,
    description: draft.description,
    category: draft.category,
    amount: draft.total,
    method: 'Cartão de crédito',
    settled: false,
    observation: draft.observation,
  })
  if (!Number.isInteger(draft.installments) || draft.installments < 1 || draft.installments > 200) {
    throw new Error('Informe um número de parcelas entre 1 e 200.')
  }
}

function validateTransactionDraft(draft: TransactionDraft): void {
  if (!parseDate(draft.date)) throw new Error('Informe uma data válida para o lançamento.')
  if (!draft.description.trim() || !Number.isFinite(draft.amount) || draft.amount <= 0) {
    throw new Error('Informe uma descrição e um valor maior que zero.')
  }
}

function transactionValues(draft: TransactionDraft): (string | number)[] {
  return [
    draft.date,
    draft.description.trim(),
    draft.category,
    draft.amount,
    draft.method,
    draft.settled ? 'Sim' : 'Não',
    draft.observation,
  ]
}

function assertTransactionUnchanged(actual: string[], expected: string[]): void {
  const matches = Array.from({ length: 7 }, (_, index) =>
    (actual[index] ?? '').trim() === (expected[index] ?? '').trim(),
  ).every(Boolean)
  if (!matches) {
    throw new Error('Este lançamento mudou na planilha. Atualize a lista antes de tentar novamente.')
  }
}

function isSettled(value: string | undefined): boolean {
  return normalize(value ?? '') === normalize('Sim')
}

function buildBalanceUpdate(
  summary: SheetRows,
  delta: number,
): { range: string; values: (string | number)[][] } | null {
  if (delta === 0) return null
  const balanceIndex = summary.findIndex((row) => normalize(row[1] ?? '') === normalize('Saldo real no Santander'))
  if (balanceIndex < 0) {
    throw new Error('Não encontrei “Saldo real no Santander” na aba Resumo; o lançamento não foi alterado.')
  }
  const balance = parseCurrency(summary[balanceIndex][2])
  if (balance === null) {
    throw new Error('O saldo real no Santander não é válido; o lançamento não foi alterado.')
  }
  return { range: `Resumo!C${balanceIndex + 1}`, values: [[balance + delta]] }
}

function assertFuelingHeaders(actual: string[]): void {
  const expected = [
    'Data',
    'Odômetro (km)',
    'Litros',
    'Valor total (R$)',
    'Preço por litro (auto)',
    'Posto',
    'Forma de pagamento',
    'Km rodados (auto)',
    'Consumo km/L (auto)',
    'Custo por km (auto)',
    'Observação',
  ]
  if (!expected.every((header, index) => normalize(actual[index] ?? '') === normalize(header))) {
    throw new Error('A estrutura da aba Abastecimentos não corresponde aos campos esperados. Nenhum dado foi gravado.')
  }
}

function validateFuelingDraft(draft: FuelingDraft): void {
  if (!draft.date || !parseDate(draft.date)) throw new Error('Informe uma data válida para o abastecimento.')
  if (!Number.isFinite(draft.total) || draft.total <= 0) throw new Error('O valor total deve ser maior que zero.')
  if (draft.odometerKm !== null && (!Number.isFinite(draft.odometerKm) || draft.odometerKm < 0)) {
    throw new Error('O odômetro deve ser um valor igual ou maior que zero.')
  }
  if (draft.liters !== null && (!Number.isFinite(draft.liters) || draft.liters <= 0)) {
    throw new Error('Os litros devem ser maiores que zero.')
  }
}

function safeErrorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : 'erro não identificado'
}
