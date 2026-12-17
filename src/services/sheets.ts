import { SPREADSHEET_ID } from '../config'
import { AuthenticationRequiredError, getAccessToken, refreshAccessToken } from './googleAuth'

export type SheetRows = string[][]

export interface SpreadsheetData {
  summary: SheetRows
  entries: SheetRows
  expenses: SheetRows
  wishes: SheetRows
  months: SheetRows
}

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
