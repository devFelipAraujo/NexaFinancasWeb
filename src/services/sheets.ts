import { SPREADSHEET_ID } from '../config'
import { parseCurrency, parseDate } from '../lib/parsing'
import { normalize } from '../lib/summary'
import { wishIdentity } from '../lib/wishChanges'
import { findFirstEmptyRow } from '../lib/sheetRows'
import { calculateBalanceAdjustment, calculateBalanceDelta } from '../lib/accounting'
import { buildFuelingWriteRanges, formatQuantity } from '../lib/fuelings'
import { AuthenticationRequiredError, getAccessToken, refreshAccessToken } from './googleAuth'

export type SheetRows = string[][]

export interface SpreadsheetData {
  summary: SheetRows
  entries: SheetRows
  expenses: SheetRows
  wishes: SheetRows
  months: SheetRows
  abastecimentos: SheetRows
}

export interface LiveSpreadsheetData {
  summary: SheetRows
  entries: SheetRows
  expenses: SheetRows
  wishes: SheetRows
  abastecimentos: SheetRows
}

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

export type ExpensePayment = 'Pix' | 'Cartão de crédito' | 'Débito' | 'Dinheiro' | 'Transferência'

export async function readSpreadsheet(signal?: AbortSignal): Promise<SpreadsheetData> {
  const [summary, entries, expenses, wishes, months, abastecimentos] = await readRanges([
    'Resumo!A:D',
    'Entradas!A:H',
    'Saídas!A:H',
    'Vontades!A:J',
    'Meses!A:E',
    'Abastecimentos!A:K',
  ], signal)
  return { summary, entries, expenses, wishes, months, abastecimentos }
}

export async function readLiveSpreadsheet(signal?: AbortSignal): Promise<LiveSpreadsheetData> {
  const [summary, entries, expenses, wishes, abastecimentos] = await readRanges([
    'Resumo!A:D',
    'Entradas!A:H',
    'Saídas!A:H',
    'Vontades!A:J',
    'Abastecimentos!A:K',
  ], signal)
  return { summary, entries, expenses, wishes, abastecimentos }
}

export async function createFueling(draft: FuelingDraft): Promise<FuelingWriteResult> {
  validateFuelingDraft(draft)
  const [headers, firstColumn] = await readRanges([
    'Abastecimentos!A1:K1',
    'Abastecimentos!A2:A201',
  ])
  assertFuelingHeaders(headers[0] ?? [])
  const fuelingRow = findFirstEmptyRow(firstColumn, 2, 201)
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
      clearForm: true,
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
    })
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
      clearForm: true,
      error: `Abastecimentos foi salvo na linha ${fuelingRow}, mas Saídas não foi confirmada. Confira as duas abas antes de repetir para evitar duplicidade. ${safeErrorMessage(cause)}`,
    }
  }
}

export async function createTransaction(
  kind: TransactionKind,
  draft: TransactionDraft,
): Promise<TransactionWriteResult> {
  const sheetName = kind === 'income' ? 'Entradas' : 'Saídas'
  const expectedHeaders = kind === 'income'
    ? ['Data', 'Descrição', 'Categoria', 'Valor (R$)', 'Forma de recebimento', 'Recebido?', 'Observação', 'Mês (auto)']
    : ['Data', 'Descrição', 'Categoria', 'Valor (R$)', 'Forma de pagamento', 'Pago?', 'Observação', 'Mês (auto)']
  const balanceDelta = calculateBalanceDelta(kind, draft.amount, draft.settled)
  const shouldChangeBalance = balanceDelta !== 0
  const [headers, column, summary] = await Promise.all([
    readRange(`${sheetName}!A1:H1`),
    readRange(`${sheetName}!B2:B`),
    shouldChangeBalance ? readRange('Resumo!A:D') : Promise.resolve([] as SheetRows),
  ])
  assertTransactionHeaders(headers[0] ?? [], expectedHeaders, sheetName)

  const rowNumber = findFirstEmptyRow(column, 2)
  if (rowNumber === null) throw new Error(`Não foi possível localizar uma linha vazia na aba ${sheetName}.`)

  const amount = Number.isFinite(draft.amount) ? draft.amount : Number.NaN
  if (!draft.description.trim() || !Number.isFinite(amount) || amount <= 0) {
    throw new Error('Informe uma descrição e um valor maior que zero.')
  }

  let newBalance: number | null = null
  if (shouldChangeBalance) {
    const balanceIndex = summary.findIndex((row) => normalize(row[1] ?? '') === normalize('Saldo real no Santander'))
    if (balanceIndex < 0) {
      throw new Error('Não encontrei “Saldo real no Santander” na aba Resumo; o lançamento não foi gravado.')
    }
    const currentBalance = parseCurrency(summary[balanceIndex][2])
    if (currentBalance === null) {
      throw new Error('O saldo real no Santander não é válido; o lançamento não foi gravado.')
    }
    newBalance = currentBalance + calculateBalanceDelta(kind, amount, draft.settled)
  }

  await updateValues(`${sheetName}!A${rowNumber}:G${rowNumber}`, [[
    draft.date,
    draft.description.trim(),
    draft.category,
    amount,
    draft.method,
    draft.settled ? 'Sim' : 'Não',
    draft.observation,
  ]])

  if (newBalance === null) return { rowNumber, balanceUpdated: false }

  const balanceIndex = summary.findIndex((row) => normalize(row[1] ?? '') === normalize('Saldo real no Santander'))
  try {
    await updateValues(`Resumo!C${balanceIndex + 1}`, [[newBalance]])
    return { rowNumber, balanceUpdated: true }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : 'erro desconhecido'
    return {
      rowNumber,
      balanceUpdated: false,
      balanceError: `O lançamento foi salvo na linha ${rowNumber} de ${sheetName}, mas o saldo real no Santander não foi atualizado (${message}). Não repita o lançamento; confira e ajuste o saldo na planilha.`,
    }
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
  const [wishes, expenses, summary] = await Promise.all([
    readRange('Vontades!A:J'),
    readRange('Saídas!B2:B'),
    readRange('Resumo!A:D'),
  ])
  const wish = wishes[rowNumber - 1]
  assertPendingWish(wish, expectedIdentity)
  const amount = parseCurrency(wish[2])
  if (amount === null || amount <= 0) {
    throw new Error('O valor desta vontade é inválido; corrija a planilha antes de aprovar.')
  }

  const expenseRow = findFirstEmptyRow(expenses, 2)
  if (expenseRow === null) throw new Error('Não foi possível localizar uma linha vazia em Saídas.')
  const isCreditCard = payment === 'Cartão de crédito'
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
        wish[9] ?? '',
      ]],
    },
    { range: `Vontades!F${rowNumber}`, values: [['Aprovado']] },
    { range: `Vontades!I${rowNumber}`, values: [['Sim']] },
  ]

  if (!isCreditCard) {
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
    if (response.status === 429) {
      throw new Error('O Google Sheets recebeu muitas solicitações. Aguarde um pouco e tente novamente.')
    }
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
