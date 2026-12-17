import { describe, expect, it } from 'vitest'
import { evaluateLowBalance, readWishes, WishChangeDetector } from './wishChanges'
import type { SheetRows } from '../services/sheets'

const pending: SheetRows = [
  ['Data', 'O que quero gastar', 'Valor', 'Local', 'Categoria', 'Aprovado?', 'Livre depois', 'Veredito', '', 'Observação'],
  ['17/12/2026', 'Tênis', 'R$ 200,00', 'Loja', 'Compras', 'Pendente', 'R$ 500,00', '', 'Não', ''],
]

describe('WishChangeDetector', () => {
  it('emits one verdict when a pending wish is rejected', () => {
    const detector = new WishChangeDetector()
    const claimed = new Set<string>()
    const claim = (key: string) => !claimed.has(key) && Boolean(claimed.add(key))
    detector.detect(readWishes(pending), new Set(), claim)

    const rejected = pending.map((row) => [...row])
    rejected[1][5] = 'Não aprovado'
    rejected[1][7] = 'Espere mais um pouco'
    expect(detector.detect(readWishes(rejected), new Set(), claim).map((change) => change.kind)).toEqual(['verdict'])
    expect(detector.detect(readWishes(rejected), new Set(), claim)).toEqual([])
  })

  it('does not notify again when identical content moves to another row', () => {
    const detector = new WishChangeDetector()
    const claim = () => true
    detector.detect(readWishes(pending), new Set(), claim)
    const moved = [pending[0], [''], pending[1]]
    expect(detector.detect(readWishes(moved), new Set(), claim)).toEqual([])
  })

  it('does not announce a pending wish created in this tab', () => {
    const detector = new WishChangeDetector()
    const created = readWishes(pending)[0]
    detector.detect([], new Set(), () => true)
    expect(detector.detect([created], new Set([created.identity]), () => true)).toEqual([])
  })

  it('does not announce old verdicts on the first read', () => {
    const detector = new WishChangeDetector()
    const approved = pending.map((row) => [...row])
    approved[1][5] = 'Aprovado'
    expect(detector.detect(readWishes(approved), new Set(), () => true)).toEqual([])
  })

  it('announces a new wish first seen with a completed verdict', () => {
    const detector = new WishChangeDetector()
    detector.detect([], new Set(), () => true)
    const approved = pending.map((row) => [...row])
    approved[1][5] = 'Aprovado'
    expect(detector.detect(readWishes(approved), new Set(), () => true).map((change) => change.kind)).toEqual(['verdict'])
  })
})

describe('evaluateLowBalance', () => {
  it('alerts once when free balance crosses below R$ 75', () => {
    expect(evaluateLowBalance(75, 74.99, true)).toEqual({ armed: false, crossedBelow: true })
    expect(evaluateLowBalance(74.99, 50, false)).toEqual({ armed: false, crossedBelow: false })
  })

  it('only rearms at R$ 90 or more', () => {
    expect(evaluateLowBalance(40, 89.99, false)).toEqual({ armed: false, crossedBelow: false })
    expect(evaluateLowBalance(89.99, 90, false)).toEqual({ armed: true, crossedBelow: false })
    expect(evaluateLowBalance(90, 74, true)).toEqual({ armed: false, crossedBelow: true })
  })
})
