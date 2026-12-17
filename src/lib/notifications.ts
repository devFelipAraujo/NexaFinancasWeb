export const ALERTA_LIVRE_MINIMO = 75
export const ALERTA_LIVRE_REARMAR = 90
const DEDUP_KEY = 'nexa:notification-dedup'

export interface AppNotice {
  title: string
  body: string
  key: string
}

export function claimNotification(key: string): boolean {
  const digest = hashKey(key)
  const storageKey = `${DEDUP_KEY}:${digest}`
  try {
    if (localStorage.getItem(storageKey) === '1') return false
    localStorage.setItem(storageKey, '1')
  } catch (error) {
    if (import.meta.env.DEV) console.warn('Não foi possível persistir a deduplicação de notificações.', error)
  }
  return true
}

export function notify(title: string, body: string): void {
  if (!('Notification' in window) || Notification.permission !== 'granted') return
  try {
    const icon = new URL(`${import.meta.env.BASE_URL}favicon.svg`, window.location.origin).href
    const notification = new Notification(title, { body, icon, tag: `nexa-${Date.now()}` })
    notification.onclick = () => {
      window.focus()
      window.dispatchEvent(new Event('nexa:open-wishes'))
      notification.close()
    }
  } catch (error) {
    if (import.meta.env.DEV) console.warn('O navegador não conseguiu exibir a notificação.', error)
  }
}

export function hashKey(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

export function localDateKey(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Fortaleza',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return `${values.year}-${values.month}-${values.day}`
}

export function fortalezaHour(date = new Date()): number {
  const hour = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Fortaleza',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date).find((part) => part.type === 'hour')?.value
  return Number(hour ?? 0)
}

export function readStoredBoolean(key: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(key)
    return value === null ? fallback : value === 'true'
  } catch {
    return fallback
  }
}

export function writeStoredValue(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch (error) {
    if (import.meta.env.DEV) console.warn(`Não foi possível salvar a configuração ${key}.`, error)
  }
}

