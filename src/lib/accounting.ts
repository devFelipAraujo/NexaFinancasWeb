import type { TransactionKind } from '../services/sheets'

export function calculateBalanceDelta(kind: TransactionKind, amount: number, settled: boolean): number {
  if (!settled) return 0
  return kind === 'income' ? amount : -amount
}
