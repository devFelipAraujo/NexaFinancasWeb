import type { TransactionKind } from '../services/sheets'

export function calculateBalanceDelta(kind: TransactionKind, amount: number, settled: boolean): number {
  if (!settled) return 0
  return kind === 'income' ? amount : -amount
}

export function calculateBalanceAdjustment(
  kind: TransactionKind,
  previousAmount: number,
  previousSettled: boolean,
  nextAmount: number,
  nextSettled: boolean,
): number {
  return calculateBalanceDelta(kind, nextAmount, nextSettled)
    - calculateBalanceDelta(kind, previousAmount, previousSettled)
}
