import { SPREADSHEET_ID } from '../config'
import { parseCurrency } from '../lib/parsing'
import { normalize } from '../lib/summary'
import { wishIdentity } from '../lib/wishChanges'
import { findFirstEmptyRow } from '../lib/sheetRows'
import { AuthenticationRequiredError, getAccessToken, refreshAccessToken } from './googleAuth'

export type SheetRows = string[][]

export interface SpreadsheetData {
  summary: SheetRows
  entries: SheetRows
  expenses: SheetRows
  wishes: SheetRows
  months: SheetRows
}

export interface LiveSpreadsheetData {
  summary: SheetRows
  expenses: SheetRows
  wishes: SheetRows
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
  const [summary, entries, expenses, wishes, months] = await Promise.all([
    readRange('Resumo!A:D', signal),
    readRange('Entradas!A:H', signal),
    readRange('Saídas!A:H', signal),
    readRange('Vontades!A:J', signal),
    readRange('Meses!A:E', signal),
  ])
  return { summary, entries, expenses, wishes, months }
}

export async function readLiveSpreadsheet(signal?: AbortSignal): Promise<LiveSpreadsheetData> {
  const [summary, expenses, wishes] = await Promise.all([
    readRange('Resumo!A:D', signal),
    readRange('Saídas!A:H', signal),
    readRange('Vontades!A:J', signal),
  ])
  return { summary, expenses, wishes }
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
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}/values/${encodeURIComponent(range)}`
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
    if (!response.ok) {
      throw new Error(`Não foi possível ler a planilha (erro ${response.status}). Tente novamente.`)
    }

    const result = (await response.json()) as { values?: unknown[][] }
    return (result.values ?? []).map((row) => row.map((cell) => String(cell ?? '')))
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
