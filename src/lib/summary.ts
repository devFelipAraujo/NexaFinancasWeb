import type { SheetRows } from '../services/sheets'

export function findSummaryValue(rows: SheetRows, itemName: string): string | undefined {
  const target = normalize(itemName)
  const row = rows.find((candidate) => normalize(candidate[1] ?? '') === target)
  return row?.[2]
}

export function normalize(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-BR')
}
