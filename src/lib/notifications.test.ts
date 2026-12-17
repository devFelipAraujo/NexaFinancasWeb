import { afterEach, describe, expect, it, vi } from 'vitest'
import { claimNotification } from './notifications'

describe('claimNotification', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('persists only a digest and claims the same notice once', () => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    })

    expect(claimNotification('verdict:17/12/2026|Tênis|20000|Loja|Compras:Não aprovado')).toBe(true)
    expect(claimNotification('verdict:17/12/2026|Tênis|20000|Loja|Compras:Não aprovado')).toBe(false)
    expect([...values.keys()][0]).toMatch(/^nexa:notification-dedup:[a-z0-9]+$/)
    expect([...values.values()]).toEqual(['1'])
  })
})
