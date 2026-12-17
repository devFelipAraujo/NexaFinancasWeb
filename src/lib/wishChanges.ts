import { parseCurrency, parseDate } from './parsing'
import { normalize } from './summary'
import type { SheetRows } from '../services/sheets'

export type WishStatus = 'Pendente' | 'Aprovado' | 'Não aprovado'

export interface TrackedWish {
  rowNumber: number
  identity: string
  date: string
  description: string
  amount: number
  location: string
  category: string
  status: WishStatus
  freeAfter: string
  verdict: string
  observation: string
}

export interface WishChange {
  kind: 'new-pending' | 'verdict'
  key: string
  wish: TrackedWish
}

export function readWishes(rows: SheetRows): TrackedWish[] {
  return rows.slice(1).flatMap((row, index) => {
    if (!row[1]?.trim() || !row[2]?.trim()) return []
    const amount = parseCurrency(row[2])
    if (amount === null) return []
    const status = parseWishStatus(row[5])
    if (!status) return []

    return [{
      rowNumber: index + 2,
      identity: wishIdentity(row),
      date: row[0] ?? '',
      description: row[1].trim(),
      amount,
      location: row[3] ?? '',
      category: row[4] ?? '',
      status,
      freeAfter: row[6] ?? '',
      verdict: row[7] ?? '',
      observation: row[9] ?? '',
    }]
  })
}

export function wishIdentity(row: string[]): string {
  const date = parseDate(row[0])
  const stableDate = date
    ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    : normalize(row[0] ?? '')
  const cents = Math.round((parseCurrency(row[2]) ?? 0) * 100)
  return [
    stableDate,
    normalize(row[1] ?? ''),
    String(cents),
    normalize(row[3] ?? ''),
    normalize(row[4] ?? ''),
  ].join('|')
}

export function parseWishStatus(value: string | undefined): WishStatus | null {
  const status = normalize(value ?? '')
  if (status === 'pendente') return 'Pendente'
  if (status === 'aprovado') return 'Aprovado'
  if (status === 'não aprovado' || status === 'nao aprovado') return 'Não aprovado'
  return null
}

export class WishChangeDetector {
  private previous: Map<string, WishStatus> | null = null

  reset(): void {
    this.previous = null
  }

  detect(
    wishes: TrackedWish[],
    createdThisSession: ReadonlySet<string>,
    claim: (key: string) => boolean,
  ): WishChange[] {
    const current = new Map(wishes.map((wish) => [wish.identity, wish.status]))
    if (!this.previous) {
      this.previous = current
      return []
    }

    const changes: WishChange[] = []
    for (const wish of wishes) {
      const previousStatus = this.previous.get(wish.identity)
      let kind: WishChange['kind'] | null = null
      if (previousStatus === 'Pendente' && wish.status !== 'Pendente') {
        kind = 'verdict'
      } else if (!previousStatus && wish.status === 'Pendente' && !createdThisSession.has(wish.identity)) {
        kind = 'new-pending'
      } else if (!previousStatus && wish.status !== 'Pendente') {
        kind = 'verdict'
      }

      if (kind) {
        const key = `${kind}:${wish.identity}:${wish.status}`
        if (claim(key)) changes.push({ kind, key, wish })
      }
    }
    this.previous = current
    return changes
  }
}

export interface LowBalanceState {
  armed: boolean
  crossedBelow: boolean
}

export function evaluateLowBalance(
  previous: number | null,
  current: number | null,
  armed: boolean,
  minimum = 75,
  rearmAt = 90,
): LowBalanceState {
  if (current === null) return { armed, crossedBelow: false }
  if (current >= rearmAt) return { armed: true, crossedBelow: false }
  if (armed && previous !== null && previous >= minimum && current < minimum) {
    return { armed: false, crossedBelow: true }
  }
  return { armed, crossedBelow: false }
}
