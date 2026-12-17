import type { SheetRows } from '../services/sheets'

export function findFirstEmptyRow(rows: SheetRows, firstRow: number, lastRow?: number): number | null {
  const capacity = lastRow === undefined ? rows.length : lastRow - firstRow + 1
  const values = rows.slice(0, Math.max(0, capacity))
  const emptyIndex = values.findIndex((row) => !row[0]?.trim())
  if (emptyIndex >= 0) return firstRow + emptyIndex
  if (lastRow !== undefined && rows.length >= capacity) return null
  const nextRow = firstRow + rows.length
  return lastRow === undefined || nextRow <= lastRow ? nextRow : null
}
