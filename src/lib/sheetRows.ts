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

export function findFirstAvailableBlock(
  rows: SheetRows,
  firstRow: number,
  lastRow: number,
  blockSize: number,
): number | null {
  const capacity = lastRow - firstRow + 1
  for (let start = 0; start <= capacity - blockSize; start += 1) {
    if (rows.slice(start, start + blockSize).every((row) => !row[0]?.trim())) {
      return firstRow + start
    }
  }
  return null
}

export function findNextAppendRow(rows: SheetRows, firstRow: number, lastRow: number): number | null {
  let lastOccupied = -1
  rows.forEach((row, index) => {
    if (row[0]?.trim()) lastOccupied = index
  })
  const nextRow = firstRow + lastOccupied + 1
  return nextRow <= lastRow ? nextRow : null
}
