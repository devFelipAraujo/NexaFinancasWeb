const monthNames: Record<string, number> = {
  jan: 1,
  janeiro: 1,
  fev: 2,
  fevereiro: 2,
  mar: 3,
  março: 3,
  abr: 4,
  abril: 4,
  mai: 5,
  maio: 5,
  jun: 6,
  junho: 6,
  jul: 7,
  julho: 7,
  ago: 8,
  agosto: 8,
  set: 9,
  setembro: 9,
  out: 10,
  outubro: 10,
  nov: 11,
  novembro: 11,
  dez: 12,
  dezembro: 12,
}

export function parseCurrency(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || value.trim() === '') return null

  let normalized = value.trim().replace(/[^\d,.-]/g, '')
  const negative = normalized.startsWith('-') || /^\(.*\)$/.test(value.trim())
  normalized = normalized.replace(/[()]/g, '')

  if (normalized.includes(',') && normalized.includes('.')) {
    normalized = normalized.replace(/\./g, '').replace(',', '.')
  } else if (normalized.includes(',')) {
    normalized = normalized.replace(',', '.')
  } else if (/^-?\d{1,3}(\.\d{3})+$/.test(normalized)) {
    normalized = normalized.replace(/\./g, '')
  }

  const parsed = Number(normalized)
  if (!Number.isFinite(parsed)) return null
  return negative ? -Math.abs(parsed) : parsed
}

export function parseDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value !== 'string' || value.trim() === '') return null
  const input = value.trim()

  const brazilianDate = input.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (brazilianDate) {
    const [, dayText, monthText, yearText] = brazilianDate
    return makeDate(Number(yearText), Number(monthText), Number(dayText))
  }

  const isoDate = input.match(/^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/)
  if (isoDate) {
    const [, yearText, monthText, dayText] = isoDate
    return makeDate(Number(yearText), Number(monthText), Number(dayText))
  }

  const monthDate = input.toLocaleLowerCase('pt-BR').match(/^([a-zç]{3,})\.?\/(\d{4})$/)
  if (monthDate) {
    const monthKey = monthDate[1].replace(/\.$/, '')
    const month = monthNames[monthKey] ?? monthNames[monthKey.slice(0, 3)]
    if (month) return makeDate(Number(monthDate[2]), month, 1)
  }

  return null
}

function makeDate(year: number, month: number, day: number): Date | null {
  const date = new Date(year, month - 1, day)
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null
  }
  return date
}

export function formatCurrency(value: number | null): string {
  return value === null
    ? '—'
    : new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value)
}

export function formatDate(value: unknown): string {
  const date = parseDate(value)
  return date
    ? new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(date)
    : '—'
}

export function formatMonth(value: unknown): string {
  const date = parseDate(value)
  return date
    ? new Intl.DateTimeFormat('pt-BR', { month: 'long', year: 'numeric' }).format(date)
    : typeof value === 'string' && value.trim()
      ? value
      : 'Mês não informado'
}
