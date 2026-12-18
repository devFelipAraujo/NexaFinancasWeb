import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { AuthenticationRequiredError, clearGoogleToken, signInWithGoogle } from './services/googleAuth'
import {
  approveWish,
  createWish,
  createTransaction,
  createFueling,
  createCardPurchase,
  deleteTransaction,
  payCardInvoice,
  readSpreadsheet,
  rejectWish,
  SpreadsheetRateLimitError,
  updateTransaction,
  type CardPurchaseDraft,
  type ExpensePayment,
  type SheetRows,
  type SpreadsheetData,
  type TransactionDraft,
  type TransactionKind,
  type FuelingDraft,
  type WishDraft,
} from './services/sheets'
import { findSummaryValue, normalize } from './lib/summary'
import { formatCurrency, formatDate, formatMonth, parseCurrency, parseDate } from './lib/parsing'
import { effectiveCardRecords, invoiceMonthForPurchase, readCardRecords, summarizeCard, type CardRecord } from './lib/card'
import {
  ALERTA_LIVRE_REARMAR,
  ALERTA_LIVRE_MINIMO,
  claimNotification,
  fortalezaHour,
  localDateKey,
  notify,
  readStoredBoolean,
  writeStoredValue,
  type AppNotice,
} from './lib/notifications'
import {
  evaluateLowBalance,
  readWishes,
  WishChangeDetector,
  type TrackedWish,
  type WishStatus,
  wishIdentity,
} from './lib/wishChanges'
import { formatQuantity, readFuelings, summarizeFuelings } from './lib/fuelings'
import type { FuelingRecord } from './lib/fuelings'

type Screen = 'overview' | 'transactions' | 'transaction-new' | 'transaction-detail' | 'transaction-edit' | 'card' | 'fuelings' | 'wishes' | 'settings'

interface AppSettings {
  notificationsEnabled: boolean
  dailyRhythmEnabled: boolean
  endOfDayReminderEnabled: boolean
  lowBalanceLimit: number
  pollingSeconds: number
}

interface Transaction {
  kind: TransactionKind
  rowNumber: number
  date: string
  description: string
  category: string
  amount: number | null
  method: string
  settled: boolean
  observation: string
  rawValues: string[]
  cardReference: string | null
  cardInstallment: number | null
  cardInstallments: number | null
}

interface Wish extends TrackedWish {}

const SETTINGS_KEY = 'nexa:settings'
const LOW_BALANCE_ARMED_KEY = 'nexa:low-balance-armed'
const RHYTHM_NOTICE_DAY_KEY = 'nexa:rhythm-notice-day'
const END_REMINDER_DAY_KEY = 'nexa:end-reminder-day'
const LAST_WEB_LAUNCH_DAY_KEY = 'nexa:last-web-launch-day'
const wishCategories = [
  'Renda',
  'Alimentação',
  'Compras',
  'Transporte',
  'Lazer',
  'Educação',
  'Família',
  'Cuidados pessoais',
  'Parcelas',
  'Cartão',
  'Outros',
]
const paymentMethods: ExpensePayment[] = ['Pix', 'Cartão de crédito', 'Débito', 'Dinheiro', 'Transferência']
const summaryLabels = {
  month: 'Mês escolhido',
  income: 'Entradas no mês',
  expenses: 'Saídas no mês',
  monthlyBalance: 'Saldo do mês',
  realBalance: 'Saldo real no Santander',
  creditCard: 'Fatura do cartão (a pagar)',
  openCard: 'Fatura aberta do cartão (informativo)',
  cardLimit: 'Limite total do cartão',
  cardLimitUsed: 'Limite usado',
  cardLimitAvailable: 'Limite disponível',
  closingDay: 'Dia de fechamento da fatura',
  dueDay: 'Dia de vencimento da fatura',
  nextClosing: 'Próximo fechamento',
  nextDue: 'Próximo vencimento',
  realSurplus: 'Sobra real',
  reserve: 'Reserva (intocável)',
  freeBalance: 'Livre real',
  dailyPace: 'Ritmo do livre por dia',
} as const

const initialSettings: AppSettings = {
  notificationsEnabled: false,
  dailyRhythmEnabled: true,
  endOfDayReminderEnabled: false,
  lowBalanceLimit: ALERTA_LIVRE_MINIMO,
  pollingSeconds: 30,
}

export default function App() {
  const [authenticated, setAuthenticated] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [data, setData] = useState<SpreadsheetData | null>(null)
  const [lastSynced, setLastSynced] = useState<Date | null>(null)
  const [settings, setSettings] = useState<AppSettings>(loadSettings)
  const [screen, setScreen] = useState<Screen>('overview')
  const [notices, setNotices] = useState<Array<AppNotice & { id: number }>>([])
  const [actionBusy, setActionBusy] = useState(false)
  const [approvalWish, setApprovalWish] = useState<Wish | null>(null)
  const [paymentMethod, setPaymentMethod] = useState<ExpensePayment>('Pix')
  const [selectedTransaction, setSelectedTransaction] = useState<Transaction | null>(null)
  const dataRef = useRef<SpreadsheetData | null>(null)
  const inFlightRef = useRef<Promise<void> | null>(null)
  const detectorRef = useRef(new WishChangeDetector())
  const previousFreeRef = useRef<number | null>(null)
  const previousMetricsRef = useRef<Record<string, number | null> | null>(null)
  const changedMetricNamesRef = useRef<string[]>([])
  const createdWishIdentitiesRef = useRef(new Set<string>())
  const noticeIdRef = useRef(0)
  const settingsRef = useRef(settings)
  const baselineReadyRef = useRef(false)
  const suppressNextNoticesRef = useRef(false)
  const rateLimitAttemptsRef = useRef(0)
  const retryAtRef = useRef(0)

  useEffect(() => {
    settingsRef.current = settings
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
    } catch (cause) {
      if (import.meta.env.DEV) console.warn('Não foi possível salvar as configurações locais.', cause)
    }
  }, [settings])

  const presentNotice = useCallback((title: string, body: string, key: string, browserNotification = true) => {
    const notice = { title, body, key, id: ++noticeIdRef.current }
    setNotices((current) => [...current.slice(-2), notice])
    window.setTimeout(() => {
      setNotices((current) => current.filter((item) => item.id !== notice.id))
    }, 9000)
    if (browserNotification && settingsRef.current.notificationsEnabled) notify(title, body)
  }, [])

  const refresh = useCallback((): Promise<void> => {
    if (!authenticated) return Promise.resolve()
    if (retryAtRef.current > Date.now()) return Promise.resolve()
    if (inFlightRef.current) return inFlightRef.current

    setLoading(true)
    setError('')
    const request = (async () => {
      try {
        const nextData = await readSpreadsheet()
        dataRef.current = nextData
        setData(nextData)
        setLastSynced(new Date())
        rateLimitAttemptsRef.current = 0
        retryAtRef.current = 0
      } catch (cause) {
        if (cause instanceof AuthenticationRequiredError) {
          clearGoogleToken()
          detectorRef.current.reset()
          previousFreeRef.current = null
          previousMetricsRef.current = null
          dataRef.current = null
          setData(null)
          setAuthenticated(false)
          setError(cause.message)
        } else if (cause instanceof SpreadsheetRateLimitError) {
          rateLimitAttemptsRef.current += 1
          const delay = Math.min(5 * 60_000, 15_000 * (2 ** (rateLimitAttemptsRef.current - 1)))
          retryAtRef.current = Date.now() + delay
          setError(`${cause.message} Nova tentativa em ${Math.ceil(delay / 1000)} segundos.`)
        } else {
          setError(cause instanceof Error ? cause.message : 'Ocorreu um erro ao ler a planilha.')
        }
      } finally {
        setLoading(false)
        inFlightRef.current = null
      }
    })()
    inFlightRef.current = request
    return request
  }, [authenticated])

  async function refreshAfterMutation() {
    const activeRead = inFlightRef.current
    if (activeRead) await activeRead
    await refresh()
  }

  useEffect(() => {
    if (authenticated) void refresh()
  }, [authenticated, refresh])

  useEffect(() => {
    if (!authenticated) return
    let timer = 0
    let disposed = false
    const schedule = () => {
      if (disposed) return
      const baseDelay = Math.max(15, settings.pollingSeconds) * 1000
      const retryDelay = Math.max(0, retryAtRef.current - Date.now())
      timer = window.setTimeout(() => {
        if (document.visibilityState === 'visible') {
          void refresh().finally(schedule)
        } else {
          schedule()
        }
      }, Math.max(baseDelay, retryDelay))
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        window.clearTimeout(timer)
        void refresh().finally(schedule)
      }
    }
    schedule()
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      disposed = true
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [authenticated, refresh, settings.pollingSeconds])

  useEffect(() => {
    const openWishes = () => setScreen('wishes')
    window.addEventListener('nexa:open-wishes', openWishes)
    return () => window.removeEventListener('nexa:open-wishes', openWishes)
  }, [])

  useEffect(() => {
    if (!data) return
    const today = localDateKey()
    const wishes = readWishes(data.wishes)
    const changes = detectorRef.current.detect(
      wishes,
      createdWishIdentitiesRef.current,
      claimNotification,
    )
    const free = getMetric(data.summary, summaryLabels.freeBalance)
    const reserve = getMetric(data.summary, summaryLabels.reserve)
    const pace = getMetric(data.summary, summaryLabels.dailyPace)
    const currentMetrics: Record<string, number | null> = {
      livre: free,
      reserva: reserve,
      sobra: getMetric(data.summary, summaryLabels.realSurplus),
      ritmo: pace,
      vontadesPendentes: wishes.filter((wish) => wish.status === 'Pendente').length,
    }

    if (!baselineReadyRef.current) {
      baselineReadyRef.current = true
      previousFreeRef.current = free
      previousMetricsRef.current = currentMetrics
      if (settings.dailyRhythmEnabled) writeStoredValue(RHYTHM_NOTICE_DAY_KEY, today)
      const closingDate = parseDate(findSummaryValue(data.summary, summaryLabels.nextClosing))
      if (closingDate && dateKey(closingDate) === today) claimNotification(`card-closing:${today}`)
      const dueDate = parseDate(findSummaryValue(data.summary, summaryLabels.nextDue))
      if (dueDate && dateKey(dueDate) === today) claimNotification(`card-due:${today}`)
      if (settings.endOfDayReminderEnabled && fortalezaHour() >= 20) {
        writeStoredValue(END_REMINDER_DAY_KEY, today)
      }
      return
    }

    if (suppressNextNoticesRef.current) {
      suppressNextNoticesRef.current = false
      previousFreeRef.current = free
      previousMetricsRef.current = currentMetrics
      if (settings.dailyRhythmEnabled) writeStoredValue(RHYTHM_NOTICE_DAY_KEY, today)
      const closingDate = parseDate(findSummaryValue(data.summary, summaryLabels.nextClosing))
      if (closingDate && dateKey(closingDate) === today) claimNotification(`card-closing:${today}`)
      const dueDate = parseDate(findSummaryValue(data.summary, summaryLabels.nextDue))
      if (dueDate && dateKey(dueDate) === today) claimNotification(`card-due:${today}`)
      if (settings.endOfDayReminderEnabled && fortalezaHour() >= 20) {
        writeStoredValue(END_REMINDER_DAY_KEY, today)
      }
      return
    }

    changes.forEach(({ kind, wish, key }) => {
      if (kind === 'verdict') {
        const body = wish.status === 'Aprovado'
          ? `Aprovado: ${wish.description} — livre depois: ${formatCurrency(parseCurrency(wish.freeAfter))} (vontade ${formatCurrency(wish.amount)})`
          : `Não aprovado: ${wish.description} (${formatCurrency(wish.amount)}) — ${wish.verdict || wish.observation || 'sem observação'}`
        presentNotice('Veredito do Caju', body, key)
      } else {
        presentNotice(
          'Nova vontade pendente',
          `${wish.description} — ${formatCurrency(wish.amount)} · Livre depois: ${formatCurrency(parseCurrency(wish.freeAfter))}`,
          key,
        )
      }
    })

    if (previousMetricsRef.current) {
      changedMetricNamesRef.current = Object.keys(currentMetrics).filter((key) =>
        previousMetricsRef.current?.[key] !== currentMetrics[key],
      )
    }
    previousMetricsRef.current = currentMetrics
    const armed = readStoredBoolean(LOW_BALANCE_ARMED_KEY, true)
    const lowBalance = evaluateLowBalance(
      previousFreeRef.current,
      free,
      armed,
      settings.lowBalanceLimit,
      ALERTA_LIVRE_REARMAR,
    )
    writeStoredValue(LOW_BALANCE_ARMED_KEY, String(lowBalance.armed))
    if (lowBalance.crossedBelow && free !== null && claimNotification(`low-balance:${today}`)) {
      const body = free < 0
        ? `Livre negativo em ${formatCurrency(free)} — isso indica que mexeu na reserva. Ritmo de ${formatCurrency(pace)}/dia. Reserva de ${formatCurrency(reserve)}.`
        : `Livre em ${formatCurrency(free)} — ritmo de ${formatCurrency(pace)}/dia até o fim do mês. Reserva de ${formatCurrency(reserve)} intacta.`
      presentNotice('Livre apertando', body, `low-balance:${today}`)
    }
    previousFreeRef.current = free

    if (settings.dailyRhythmEnabled && pace !== null && localStorageValue(RHYTHM_NOTICE_DAY_KEY) !== today) {
      writeStoredValue(RHYTHM_NOTICE_DAY_KEY, today)
      presentNotice(
        'Ritmo de hoje',
        `Hoje tu pode gastar até ${formatCurrency(pace)} sem mexer na reserva. Livre atual: ${formatCurrency(free)}.`,
        `daily-rhythm:${today}`,
      )
    }

    const closingDate = parseDate(findSummaryValue(data.summary, summaryLabels.nextClosing))
    if (closingDate && dateKey(closingDate) === today && claimNotification(`card-closing:${today}`)) {
      presentNotice('Fechamento do cartão', 'A fatura do cartão fecha hoje.', `card-closing:${today}`)
    }
    const dueDate = parseDate(findSummaryValue(data.summary, summaryLabels.nextDue))
    if (dueDate && dateKey(dueDate) === today && claimNotification(`card-due:${today}`)) {
      presentNotice('Vencimento do cartão', 'A fatura do cartão vence hoje.', `card-due:${today}`)
    }

    const hour = fortalezaHour()
    if (
      settings.endOfDayReminderEnabled &&
      hour >= 20 &&
      localStorageValue(LAST_WEB_LAUNCH_DAY_KEY) !== today &&
      localStorageValue(END_REMINDER_DAY_KEY) !== today
    ) {
      writeStoredValue(END_REMINDER_DAY_KEY, today)
      presentNotice(
        'Lançou tudo hoje?',
        'Se gastou algo hoje, lança rapidinho pra manter o livre certo.',
        `end-reminder:${today}`,
      )
    }
  }, [data, presentNotice, settings.dailyRhythmEnabled, settings.endOfDayReminderEnabled, settings.lowBalanceLimit])

  async function handleSignIn() {
    setConnecting(true)
    setError('')
    try {
      await signInWithGoogle()
      detectorRef.current.reset()
      previousFreeRef.current = null
      previousMetricsRef.current = null
      baselineReadyRef.current = false
      suppressNextNoticesRef.current = false
      dataRef.current = null
      setData(null)
      setAuthenticated(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível entrar com o Google.')
    } finally {
      setConnecting(false)
    }
  }

  async function enableNotifications() {
    if (!('Notification' in window)) {
      presentNotice('Notificações indisponíveis', 'Este navegador não oferece notificações. Os avisos continuarão aparecendo nesta página.', 'permission-unavailable', false)
      return
    }
    if (Notification.permission === 'denied') {
      presentNotice('Permissão bloqueada', 'Ative as notificações nas configurações do navegador para receber avisos fora da página.', 'permission-denied', false)
      return
    }
    let permission: NotificationPermission
    try {
      permission = Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission()
    } catch {
      setSettings((current) => ({ ...current, notificationsEnabled: false }))
      presentNotice('Avisos nesta página', 'Não foi possível solicitar permissão. Os avisos continuarão nesta página.', 'permission-request-failed', false)
      return
    }
    if (permission === 'granted') {
      setSettings((current) => ({ ...current, notificationsEnabled: true }))
      presentNotice('Notificações ativadas', 'Os avisos também poderão aparecer enquanto a NexaFinanças estiver aberta.', 'permission-granted', false)
    } else {
      setSettings((current) => ({ ...current, notificationsEnabled: false }))
      presentNotice('Avisos nesta página', 'Sem permissão do navegador, os avisos aparecem somente aqui na NexaFinanças.', 'permission-not-granted', false)
    }
  }

  async function saveNewWish(draft: WishDraft) {
    setActionBusy(true)
    setError('')
    try {
      const identity = wishIdentity([draft.date, draft.description, String(draft.amount), draft.location, draft.category])
      createdWishIdentitiesRef.current.add(identity)
      const rowNumber = await createWish(draft)
      if (import.meta.env.DEV) console.info(`Vontade gravada na linha ${rowNumber}.`)
      presentNotice('Vontade cadastrada', 'Sua vontade foi salva na planilha para você acompanhar.', `wish-created:${identity}`, false)
      suppressNextNoticesRef.current = true
      await refreshAfterMutation()
    } catch (cause) {
      if (cause instanceof AuthenticationRequiredError) {
        clearGoogleToken()
        setAuthenticated(false)
        setError(cause.message)
      } else {
        setError(cause instanceof Error ? cause.message : 'Não foi possível cadastrar a vontade.')
      }
    } finally {
      setActionBusy(false)
    }
  }

  async function saveTransaction(kind: TransactionKind, draft: TransactionDraft): Promise<boolean> {
    setActionBusy(true)
    setError('')
    try {
      const result = await createTransaction(kind, draft)
      if (import.meta.env.DEV) {
        console.info(`Lançamento de ${kind === 'income' ? 'entrada' : 'saída'} gravado na linha ${result.rowNumber}.`)
      }
      writeStoredValue(LAST_WEB_LAUNCH_DAY_KEY, localDateKey())
      presentNotice(
        kind === 'income' ? 'Entrada registrada' : 'Saída registrada',
        result.balanceError
          ? 'O lançamento foi salvo. Confira o aviso sobre o saldo real.'
          : 'O lançamento foi salvo na planilha.',
        `transaction:${kind}:${result.rowNumber}:${localDateKey()}`,
        false,
      )
      suppressNextNoticesRef.current = true
      await refreshAfterMutation()
      if (result.balanceError) setError(result.balanceError)
      return true
    } catch (cause) {
      if (cause instanceof AuthenticationRequiredError) {
        clearGoogleToken()
        setAuthenticated(false)
        setError(cause.message)
      } else {
        setError(cause instanceof Error ? cause.message : 'Não foi possível salvar o lançamento.')
      }
      return false
    } finally {
      setActionBusy(false)
    }
  }

  async function saveCardPurchase(draft: CardPurchaseDraft): Promise<boolean> {
    setActionBusy(true)
    setError('')
    try {
      const result = await createCardPurchase(draft)
      writeStoredValue(LAST_WEB_LAUNCH_DAY_KEY, localDateKey())
      presentNotice(
        'Compra no cartão registrada',
        `${result.installments} parcela(s) foram registradas em Saídas e Cartão. Nenhum saldo foi descontado.`,
        `card-purchase:${result.firstCardRow}:${localDateKey()}`,
        false,
      )
      suppressNextNoticesRef.current = true
      await refreshAfterMutation()
      return true
    } catch (cause) {
      if (cause instanceof AuthenticationRequiredError) {
        clearGoogleToken()
        setAuthenticated(false)
        setError(cause.message)
      } else {
        setError(cause instanceof Error ? cause.message : 'Não foi possível registrar a compra no cartão.')
      }
      return false
    } finally {
      setActionBusy(false)
    }
  }

  async function settleCardInvoice(invoiceMonth: string): Promise<void> {
    setActionBusy(true)
    setError('')
    try {
      const result = await payCardInvoice(invoiceMonth)
      writeStoredValue(LAST_WEB_LAUNCH_DAY_KEY, localDateKey())
      suppressNextNoticesRef.current = true
      await refreshAfterMutation()
      presentNotice(
        'Fatura marcada como paga',
        `${formatCurrency(result.total)} pagos; ${result.items} item(ns) atualizados. Nenhuma saída nova foi criada.`,
        `card-invoice-paid:${invoiceMonth}:${localDateKey()}`,
        false,
      )
    } catch (cause) {
      if (cause instanceof AuthenticationRequiredError) {
        clearGoogleToken()
        setAuthenticated(false)
        setError(cause.message)
      } else {
        setError(cause instanceof Error ? cause.message : 'Não foi possível pagar a fatura.')
      }
    } finally {
      setActionBusy(false)
    }
  }

  async function editTransaction(transaction: Transaction, draft: TransactionDraft): Promise<boolean> {
    setActionBusy(true)
    setError('')
    try {
      await updateTransaction(transaction.kind, transaction.rowNumber, transaction.rawValues, draft)
      suppressNextNoticesRef.current = true
      await refreshAfterMutation()
      setSelectedTransaction(null)
      setScreen('transactions')
      presentNotice('Lançamento atualizado', 'As alterações foram salvas na planilha.', `transaction-updated:${transaction.kind}:${transaction.rowNumber}`, false)
      return true
    } catch (cause) {
      if (cause instanceof AuthenticationRequiredError) {
        clearGoogleToken()
        setAuthenticated(false)
        setError(cause.message)
      } else {
        setError(cause instanceof Error ? cause.message : 'Não foi possível editar o lançamento.')
      }
      return false
    } finally {
      setActionBusy(false)
    }
  }

  async function removeTransaction(transaction: Transaction): Promise<boolean> {
    setActionBusy(true)
    setError('')
    try {
      await deleteTransaction(transaction.kind, transaction.rowNumber, transaction.rawValues)
      suppressNextNoticesRef.current = true
      await refreshAfterMutation()
      setSelectedTransaction(null)
      setScreen('transactions')
      presentNotice('Lançamento excluído', 'O lançamento foi removido da planilha.', `transaction-deleted:${transaction.kind}:${transaction.rowNumber}`, false)
      return true
    } catch (cause) {
      if (cause instanceof AuthenticationRequiredError) {
        clearGoogleToken()
        setAuthenticated(false)
        setError(cause.message)
      } else {
        setError(cause instanceof Error ? cause.message : 'Não foi possível excluir o lançamento.')
      }
      return false
    } finally {
      setActionBusy(false)
    }
  }

  async function saveFueling(draft: FuelingDraft): Promise<boolean> {
    setActionBusy(true)
    setError('')
    try {
      const result = await createFueling(draft)
      if (import.meta.env.DEV) {
        console.info(`Abastecimento: linha ${result.fuelingRow}; saída: ${result.expenseRow ?? 'não confirmada'}.`)
      }
      writeStoredValue(LAST_WEB_LAUNCH_DAY_KEY, localDateKey())
      suppressNextNoticesRef.current = true
      await refreshAfterMutation()
      if (result.error) {
        setError(result.error)
        presentNotice('Cadastro incompleto', result.error, `fueling-error:${result.fuelingRow}`, false)
      } else {
        presentNotice('Abastecimento registrado', 'O abastecimento e o lançamento em Saídas foram salvos.', `fueling-created:${result.fuelingRow}`, false)
      }
      return result.clearForm
    } catch (cause) {
      if (cause instanceof AuthenticationRequiredError) {
        clearGoogleToken()
        setAuthenticated(false)
        setError(cause.message)
      } else {
        setError(cause instanceof Error ? cause.message : 'Não foi possível registrar o abastecimento.')
      }
      return false
    } finally {
      setActionBusy(false)
    }
  }

  async function confirmApproval() {
    if (!approvalWish) return
    setActionBusy(true)
    setError('')
    try {
      const expenseRow = await approveWish(approvalWish.rowNumber, approvalWish.identity, paymentMethod)
      if (import.meta.env.DEV) console.info(`Vontade aprovada e migrada para Saídas na linha ${expenseRow}.`)
      setApprovalWish(null)
      writeStoredValue(LAST_WEB_LAUNCH_DAY_KEY, localDateKey())
      presentNotice('Vontade aprovada', 'A vontade foi aprovada e migrada para Saídas.', `wish-approved:${approvalWish.identity}`, false)
      suppressNextNoticesRef.current = true
      await refreshAfterMutation()
    } catch (cause) {
      if (cause instanceof AuthenticationRequiredError) {
        clearGoogleToken()
        setAuthenticated(false)
        setError(cause.message)
      } else {
        setError(cause instanceof Error ? cause.message : 'Não foi possível aprovar a vontade.')
      }
    } finally {
      setActionBusy(false)
    }
  }

  async function markNotApproved(wish: Wish) {
    setActionBusy(true)
    setError('')
    try {
      await rejectWish(wish.rowNumber, wish.identity)
      suppressNextNoticesRef.current = true
      await refreshAfterMutation()
    } catch (cause) {
      if (cause instanceof AuthenticationRequiredError) {
        clearGoogleToken()
        setAuthenticated(false)
        setError(cause.message)
      } else {
        setError(cause instanceof Error ? cause.message : 'Não foi possível atualizar o veredito.')
      }
    } finally {
      setActionBusy(false)
    }
  }

  function navigate(next: Screen) {
    setScreen(next)
  }

  function signOut() {
    clearGoogleToken()
    detectorRef.current.reset()
    previousFreeRef.current = null
    previousMetricsRef.current = null
    baselineReadyRef.current = false
    suppressNextNoticesRef.current = false
    createdWishIdentitiesRef.current.clear()
    dataRef.current = null
    setData(null)
    setAuthenticated(false)
  }

  if (!authenticated) {
    return (
      <main className="login-page">
        <div className="login-decoration decoration-one" />
        <div className="login-decoration decoration-two" />
        <section className="login-card" aria-labelledby="login-title">
          <div className="brand-mark" aria-hidden="true">n</div>
          <p className="eyebrow">SUAS FINANÇAS, MAIS CLARAS</p>
          <h1 id="login-title">Bem-vindo à<br /><span>NexaFinanças</span></h1>
          <p className="login-copy">
            Acesse seu painel financeiro com a conta Google que tem acesso à planilha
            <strong> Finanças do Felipe</strong>.
          </p>
          <button className="google-button" onClick={handleSignIn} disabled={connecting}>
            <GoogleGlyph />
            {connecting ? 'Conectando...' : 'Entrar com Google'}
          </button>
          {error && <div className="alert error-alert" role="alert">{error}</div>}
          <div className="privacy-note">
            <span className="lock-glyph" aria-hidden="true">⌑</span>
            Seus dados ficam na sua planilha. O acesso é feito diretamente pelo navegador.
          </div>
        </section>
        <p className="login-footnote">Seu dinheiro. Sua clareza. Seu ritmo.</p>
      </main>
    )
  }

  if (loading && !data) return <LoadingScreen />

  if (!data) {
    return (
      <main className="error-page">
        <div className="brand-mark" aria-hidden="true">n</div>
        <h1>Não conseguimos carregar seu painel</h1>
        <p>{error || 'Confira a conexão e tente novamente.'}</p>
        <button className="primary-button" onClick={() => void refresh()}>Tentar novamente</button>
        <button className="text-button" onClick={signOut}>Voltar ao login</button>
      </main>
    )
  }

  const currentWishes = readWishes(data.wishes)

  return (
    <>
      <div className="app-shell">
        <aside className="sidebar">
          <a className="sidebar-brand" href="#" aria-label="NexaFinanças início" onClick={(event) => { event.preventDefault(); navigate('overview') }}>
            <span className="brand-mark small" aria-hidden="true">n</span>
            <span>Nexa<span>Finanças</span></span>
          </a>
          <div className="sidebar-section-label">ESPAÇO FINANCEIRO</div>
          <nav className="side-nav" aria-label="Navegação principal">
            <button className={screen === 'overview' ? 'nav-item active' : 'nav-item'} onClick={() => navigate('overview')}>
              <span className="nav-icon">◫</span> Visão geral
            </button>
            <button className={['transactions', 'transaction-new', 'transaction-detail', 'transaction-edit'].includes(screen) ? 'nav-item active' : 'nav-item'} onClick={() => navigate('transactions')}>
              <span className="nav-icon">↕</span> Lançamentos
            </button>
            <button className={screen === 'card' ? 'nav-item active' : 'nav-item'} onClick={() => navigate('card')}>
              <span className="nav-icon">▤</span> Cartão
            </button>
            <button className={screen === 'fuelings' ? 'nav-item active' : 'nav-item'} onClick={() => navigate('fuelings')}>
              <span className="nav-icon">⛽</span> Abastecimentos
            </button>
            <button className={screen === 'wishes' ? 'nav-item active' : 'nav-item'} onClick={() => navigate('wishes')}>
              <span className="nav-icon">✳</span> Vontades
              {currentWishes.filter((wish) => wish.status === 'Pendente').length > 0 && (
                <span className="nav-count">{currentWishes.filter((wish) => wish.status === 'Pendente').length}</span>
              )}
            </button>
            <button className={screen === 'settings' ? 'nav-item active' : 'nav-item'} onClick={() => navigate('settings')}>
              <span className="nav-icon">⚙</span> Configurações
            </button>
          </nav>
          <div className="sidebar-bottom">
            <div className="connected-badge"><span /> Planilha conectada</div>
            <button className="signout-button" onClick={signOut}>Sair da conta</button>
          </div>
        </aside>

        <main className="main-content">
          <header className="topbar">
            <div className="breadcrumbs">Seu espaço <span>/</span> {screenTitle(screen)}</div>
            <div className="sync-controls">
              <span className="sync-time">
                <span className={error ? 'sync-dot sync-error-dot' : 'sync-dot'} />
                {error
                  ? 'Falha ao sincronizar'
                  : lastSynced
                    ? `Atualizado às ${lastSynced.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
                    : 'Aguardando sincronização'}
              </span>
              <button className="refresh-button" onClick={() => void refresh()} disabled={loading}>
                <span className={loading ? 'refresh-icon spinning' : 'refresh-icon'} aria-hidden="true">↻</span>
                {loading ? 'Atualizando' : 'Atualizar planilha'}
              </button>
            </div>
          </header>

          <div className="content-wrap">
            {error && (
              <div className="alert inline-alert" role="alert">
                <span>{error}</span>
                <button onClick={() => void refresh()}>Tentar novamente</button>
              </div>
            )}
            {screen === 'overview' && <Dashboard data={data} wishes={currentWishes} onOpenWishes={() => navigate('wishes')} onOpenTransactions={() => navigate('transactions')} onOpenCard={() => navigate('card')} />}
            {screen === 'transactions' && (
              <TransactionsPage
                data={data}
                onCreate={() => navigate('transaction-new')}
                onSelect={(transaction) => { setSelectedTransaction(transaction); setScreen('transaction-detail') }}
              />
            )}
            {screen === 'transaction-new' && (
              <TransactionFormPage
                key="new-transaction"
                busy={actionBusy}
                onBack={() => navigate('transactions')}
                onSave={saveTransaction}
              />
            )}
            {screen === 'transaction-detail' && selectedTransaction && (
              <TransactionDetailPage
                transaction={selectedTransaction}
                busy={actionBusy}
                onBack={() => navigate('transactions')}
                onEdit={() => navigate('transaction-edit')}
                onDelete={() => void removeTransaction(selectedTransaction)}
              />
            )}
            {screen === 'transaction-edit' && selectedTransaction && (
              <TransactionFormPage
                key={`edit-${selectedTransaction.kind}-${selectedTransaction.rowNumber}`}
                busy={actionBusy}
                initial={selectedTransaction}
                onBack={() => navigate('transaction-detail')}
                onSave={(_kind, draft) => editTransaction(selectedTransaction, draft)}
              />
            )}
            {screen === 'card' && (
              <CardPage
                data={data}
                busy={actionBusy}
                onCreate={saveCardPurchase}
                onPayInvoice={settleCardInvoice}
              />
            )}
            {screen === 'fuelings' && <FuelingsPage data={data} busy={actionBusy} onSave={saveFueling} />}
            {screen === 'wishes' && (
              <WishesPage
                data={data}
                wishes={currentWishes}
                busy={actionBusy}
                onCreate={saveNewWish}
                onApprove={(wish) => { setApprovalWish(wish); setPaymentMethod('Pix') }}
                onReject={(wish) => void markNotApproved(wish)}
              />
            )}
            {screen === 'settings' && (
              <SettingsPage
                settings={settings}
                permission={'Notification' in window ? Notification.permission : 'unsupported'}
                onChange={setSettings}
                onToggleNotifications={() => {
                  if (settings.notificationsEnabled) setSettings((current) => ({ ...current, notificationsEnabled: false }))
                  else void enableNotifications()
                }}
              />
            )}
            <footer className="dashboard-footer">
              <span>Os dados são lidos e gravados diretamente na planilha “Finanças do Felipe”.</span>
              <span>Notificações web funcionam somente com a aba aberta.</span>
            </footer>
          </div>
        </main>
      </div>

      <div className="toast-stack" aria-live="polite" aria-relevant="additions">
        {notices.map((notice) => (
          <aside className="app-toast" key={notice.id} role="status">
            <span className="toast-mark" aria-hidden="true">✳</span>
            <div><strong>{notice.title}</strong><p>{notice.body}</p></div>
            <button aria-label="Fechar aviso" onClick={() => setNotices((current) => current.filter((item) => item.id !== notice.id))}>×</button>
          </aside>
        ))}
      </div>

      {approvalWish && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setApprovalWish(null) }}>
          <section className="approval-modal" role="dialog" aria-modal="true" aria-labelledby="approval-title">
            <p className="eyebrow">CONFIRMAR MIGRAÇÃO</p>
            <h2 id="approval-title">Aprovar esta vontade?</h2>
            <p>“{approvalWish.description}” ({formatCurrency(approvalWish.amount)}) será registrada em Saídas.</p>
            <label>
              Forma de pagamento
              <select value={paymentMethod} onChange={(event) => setPaymentMethod(event.target.value as ExpensePayment)}>
                {paymentMethods.map((method) => <option key={method}>{method}</option>)}
              </select>
            </label>
            <p className="modal-help">
              {paymentMethod === 'Cartão de crédito'
                ? 'Será registrada como não paga e não reduzirá o saldo agora.'
                : 'Será registrada como paga e descontada do saldo real no Santander.'}
            </p>
            <div className="modal-actions">
              <button className="secondary-button" onClick={() => setApprovalWish(null)} disabled={actionBusy}>Cancelar</button>
              <button className="primary-button" onClick={() => void confirmApproval()} disabled={actionBusy}>
                {actionBusy ? 'Salvando...' : 'Aprovar e migrar'}
              </button>
            </div>
          </section>
        </div>
      )}
    </>
  )
}

function Dashboard({ data, wishes, onOpenWishes, onOpenTransactions, onOpenCard }: { data: SpreadsheetData; wishes: Wish[]; onOpenWishes: () => void; onOpenTransactions: () => void; onOpenCard: () => void }) {
  const metric = (label: string) => getMetric(data.summary, label)
  const month = findSummaryValue(data.summary, summaryLabels.month)
  const latestEntries = useMemo(() => getTransactions(data.entries, 'income').slice(0, 4), [data.entries])
  const latestExpenses = useMemo(() => getTransactions(data.expenses, 'expense').slice(0, 4), [data.expenses])
  const pendingWishes = wishes.filter((wish) => wish.status === 'Pendente')
  const rawCardRecords = useMemo(() => readCardRecords(data.card), [data.card])
  const closingDay = metric(summaryLabels.closingDay)
  const cardRecords = useMemo(
    () => closingDay !== null && Number.isInteger(closingDay)
      ? effectiveCardRecords(rawCardRecords, closingDay, localDateKey())
      : rawCardRecords,
    [closingDay, rawCardRecords],
  )
  const cardTotals = summarizeCard(cardRecords)
  const summaryOpenInvoice = metric(summaryLabels.openCard)
  const openInvoice = cardRecords.length ? cardTotals.openInvoice : summaryOpenInvoice ?? 0
  const displayedOpenInvoice = openInvoice > 0 ? openInvoice : null

  return (
    <>
      <section className="page-heading">
        <div>
          <p className="eyebrow">SEU DINHEIRO EM UM SÓ LUGAR</p>
          <h1>Visão geral</h1>
          <p className="heading-subtitle">Acompanhe seu mês com tranquilidade e clareza.</p>
        </div>
        <div className="month-pill">
          <span className="calendar-icon" aria-hidden="true">▦</span>
          <span>{formatMonth(month)}</span>
          <span className="readonly-hint">Da planilha</span>
        </div>
      </section>

      <section className="financial-question-panel panel" aria-labelledby="spend-question">
        <div>
          <p className="eyebrow">DISPONÍVEL SEM MEXER NA RESERVA</p>
          <h2 id="spend-question">Posso gastar agora?</h2>
          <p className="summary-how-to">{summaryHint(data.summary, summaryLabels.freeBalance)}</p>
        </div>
        <div className="spend-answer">
          <span>Livre real</span>
          <strong>{formatCurrency(metric(summaryLabels.freeBalance))}</strong>
          <span>Ritmo do livre por dia: {formatCurrency(metric(summaryLabels.dailyPace))}</span>
        </div>
      </section>

      <section className="financial-group" aria-labelledby="bank-question">
        <h2 id="bank-question">Quanto tem no banco?</h2>
        <div className="metrics-grid three-metrics">
          <MetricCard title="Saldo real no Santander" value={metric(summaryLabels.realBalance)} detail={summaryHint(data.summary, summaryLabels.realBalance)} />
          <MetricCard title="Reserva (intocável)" value={metric(summaryLabels.reserve)} detail={summaryHint(data.summary, summaryLabels.reserve)} />
          <MetricCard title="Sobra real" value={metric(summaryLabels.realSurplus)} detail={summaryHint(data.summary, summaryLabels.realSurplus)} />
        </div>
      </section>

      <section className="financial-group" aria-labelledby="month-question">
        <h2 id="month-question">Como {formatMonth(month)} está fechando?</h2>
        <div className="metrics-grid three-metrics">
          <MetricCard title="Entradas no mês" value={metric(summaryLabels.income)} detail={summaryHint(data.summary, summaryLabels.income)} />
          <MetricCard title="Saídas no mês" value={metric(summaryLabels.expenses)} detail={summaryHint(data.summary, summaryLabels.expenses)} />
          <MetricCard title="Saldo do mês" value={metric(summaryLabels.monthlyBalance)} detail={summaryHint(data.summary, summaryLabels.monthlyBalance)} />
        </div>
        <p className="accounting-warning">Saldo do mês é número de papel: inclui cartão ainda não pago e não é o dinheiro na conta.</p>
      </section>

      <section className="financial-group card-summary-group" aria-labelledby="card-question">
        <div className="panel-heading">
          <div><p className="eyebrow">INFORMAÇÃO, NÃO DESCONTO DO LIVRE</p><h2 id="card-question">Como está o cartão?</h2></div>
          <button className="panel-link" onClick={onOpenCard}>Abrir Cartão <span aria-hidden="true">→</span></button>
        </div>
        <div className="metrics-grid three-metrics">
          <MetricCard title="Fatura aberta (informativo)" value={displayedOpenInvoice} detail={summaryHint(data.summary, summaryLabels.openCard)} emptyMessage="Nenhuma fatura aberta" />
          <MetricCard title="Fatura do cartão (a pagar)" value={metric(summaryLabels.creditCard)} detail={summaryHint(data.summary, summaryLabels.creditCard)} emptyMessage="Sem valor configurado" />
          <MetricCard title="Limite total" value={metric(summaryLabels.cardLimit)} detail={summaryHint(data.summary, summaryLabels.cardLimit)} emptyMessage="Configure o limite no Resumo" />
          <MetricCard title="Limite usado" value={metric(summaryLabels.cardLimitUsed) ?? cardTotals.usedLimit} detail={summaryHint(data.summary, summaryLabels.cardLimitUsed)} />
          <MetricCard title="Limite disponível" value={metric(summaryLabels.cardLimitAvailable)} detail={summaryHint(data.summary, summaryLabels.cardLimitAvailable)} emptyMessage="Configure o limite no Resumo" />
          <SummaryTextCard title="Próximo fechamento" value={findSummaryValue(data.summary, summaryLabels.nextClosing)} />
          <SummaryTextCard title="Próximo vencimento" value={findSummaryValue(data.summary, summaryLabels.nextDue)} emptyMessage={findSummaryValue(data.summary, summaryLabels.dueDay) ? 'Sem data calculada' : 'Configure o vencimento no Resumo'} />
        </div>
        {metric(summaryLabels.cardLimit) !== null && metric(summaryLabels.cardLimitUsed) !== null && (
          <CardLimitBar used={metric(summaryLabels.cardLimitUsed) ?? 0} limit={metric(summaryLabels.cardLimit) ?? 0} />
        )}
        {cardRecords.filter((record) => record.status === 'Aberta').length === 0 && (
          <p className="card-empty-note">Nenhuma fatura aberta. A compra no cartão não deve reduzir o livre antes do pagamento.</p>
        )}
      </section>

      <div className="dashboard-columns">
        <section className="panel wishes-panel">
          <div className="panel-heading">
            <div><p className="eyebrow">ANTES DE GASTAR</p><h2>Vontades pendentes</h2></div>
            <button className="count-badge count-button" onClick={onOpenWishes} aria-label="Abrir lista de vontades">{pendingWishes.length}</button>
          </div>
          {pendingWishes.length ? (
            <div className="wish-list">
              {pendingWishes.slice(0, 5).map((wish) => (
                <article className="wish-row" key={wish.identity}>
                  <div className="wish-avatar" aria-hidden="true">{wish.description.trim().charAt(0).toLocaleUpperCase('pt-BR')}</div>
                  <div className="wish-main">
                    <strong>{wish.description}</strong>
                    <span>{[wish.location, wish.category].filter(Boolean).join(' · ') || 'Sem local ou categoria'}</span>
                    {wish.verdict && <small>{wish.verdict}</small>}
                  </div>
                  <div className="wish-values">
                    <strong>{formatCurrency(wish.amount)}</strong>
                    <span>Livre depois {formatCurrency(parseCurrency(wish.freeAfter))}</span>
                  </div>
                </article>
              ))}
            </div>
          ) : <div className="empty-state"><span aria-hidden="true">✓</span><p>Nenhuma vontade pendente por aqui.</p></div>}
          <button className="panel-link" onClick={onOpenWishes}>Ver todas as vontades <span aria-hidden="true">→</span></button>
        </section>

        <section className="guide-panel panel">
          <div className="guide-icon" aria-hidden="true">✳</div>
          <p className="eyebrow">UM LEMBRETE PRA VOCÊ</p>
          <h2>O livre é seu espaço de escolha.</h2>
          <p>Seu dinheiro disponível sem tocar na reserva. Vá no seu ritmo — com clareza, sem culpa.</p>
          <div className="guide-line" />
          <span>RESERVA É INTOCÁVEL, EXCETO EM EMERGÊNCIAS</span>
        </section>
      </div>

      <section className="panel transactions-panel">
        <div className="panel-heading transaction-title">
          <div><p className="eyebrow">MOVIMENTAÇÕES RECENTES</p><h2>Últimos lançamentos</h2></div>
          <span className="readonly-badge">Planilha conectada</span>
        </div>
        <div className="transaction-columns">
          <TransactionList title="Entradas" items={latestEntries} variant="income" />
          <TransactionList title="Saídas" items={latestExpenses} variant="expense" />
        </div>
        <button className="panel-link" onClick={onOpenTransactions}>Abrir histórico completo <span aria-hidden="true">→</span></button>
      </section>
    </>
  )
}

function TransactionsPage({
  data,
  onCreate,
  onSelect,
}: {
  data: SpreadsheetData
  onCreate: () => void
  onSelect: (transaction: Transaction) => void
}) {
  const [kind, setKind] = useState<TransactionKind>('income')
  const transactions = getTransactions(kind === 'income' ? data.entries : data.expenses, kind)

  return (
    <>
      <section className="page-heading">
        <div>
          <p className="eyebrow">HISTÓRICO DA PLANILHA</p>
          <h1>Lançamentos</h1>
          <p className="heading-subtitle">Consulte e gerencie suas entradas e saídas.</p>
        </div>
        <button className="primary-button heading-action" onClick={onCreate}>+ Novo lançamento</button>
      </section>

      <div className="transaction-tabs" role="tablist" aria-label="Tipo de lançamento">
        <button className={kind === 'income' ? 'transaction-tab selected' : 'transaction-tab'} role="tab" aria-selected={kind === 'income'} onClick={() => setKind('income')}>
          <span aria-hidden="true">↙</span> Entradas
        </button>
        <button className={kind === 'expense' ? 'transaction-tab selected' : 'transaction-tab'} role="tab" aria-selected={kind === 'expense'} onClick={() => setKind('expense')}>
          <span aria-hidden="true">↗</span> Saídas
        </button>
      </div>

      <section className="panel transaction-list-panel">
        <div className="panel-heading">
          <div><p className="eyebrow">REGISTROS</p><h2>{kind === 'income' ? 'Entradas' : 'Saídas'}</h2></div>
          <span className="readonly-badge">{transactions.length} lançamentos</span>
        </div>
        {transactions.length ? (
          <div className="managed-transaction-list">
            {transactions.map((transaction) => (
              <button
                className="managed-transaction-row"
                key={`${transaction.kind}-${transaction.rowNumber}`}
                onClick={() => onSelect(transaction)}
              >
                <span className={`transaction-icon ${kind === 'income' ? 'income' : 'expense'}`} aria-hidden="true">{kind === 'income' ? '↙' : '↗'}</span>
                <span className="transaction-info">
                  <strong>{transaction.description}</strong>
                  <span>{formatDate(transaction.date)}{transaction.category ? ` · ${transaction.category}` : ''}</span>
                </span>
                <strong className={kind === 'income' ? 'amount-income' : 'amount-expense'}>
                  {kind === 'income' ? '+' : '−'}{formatCurrency(transaction.amount)}
                </strong>
                <span className="transaction-open" aria-hidden="true">›</span>
              </button>
            ))}
          </div>
        ) : <div className="empty-state large-empty"><span aria-hidden="true">{kind === 'income' ? '↙' : '↗'}</span><p>Nenhum lançamento encontrado.</p></div>}
      </section>
    </>
  )
}

function CardPage({
  data,
  busy,
  onCreate,
  onPayInvoice,
}: {
  data: SpreadsheetData
  busy: boolean
  onCreate: (draft: CardPurchaseDraft) => Promise<boolean>
  onPayInvoice: (invoiceMonth: string) => Promise<void>
}) {
  const [date, setDate] = useState(localDateKey())
  const [description, setDescription] = useState('')
  const [category, setCategory] = useState('Compras')
  const [amount, setAmount] = useState('')
  const [installments, setInstallments] = useState('1')
  const [observation, setObservation] = useState('')
  const rawRecords = useMemo(() => readCardRecords(data.card), [data.card])
  const closingDayValue = getMetric(data.summary, summaryLabels.closingDay)
  const records = useMemo(
    () => closingDayValue !== null && Number.isInteger(closingDayValue)
      ? effectiveCardRecords(rawRecords, closingDayValue, localDateKey())
      : rawRecords,
    [closingDayValue, rawRecords],
  )
  const totals = summarizeCard(records)
  const summaryOpenInvoice = getMetric(data.summary, summaryLabels.openCard)
  const openInvoice = records.length ? totals.openInvoice : summaryOpenInvoice ?? 0
  const amountValue = parseCurrency(amount)
  const installmentCount = Number(installments)
  const closingDay = closingDayValue !== null && Number.isInteger(closingDayValue) ? closingDayValue : null
  let previewInvoiceMonth: string | null = null
  if (closingDay !== null && date) {
    try {
      previewInvoiceMonth = invoiceMonthForPurchase(date, closingDay)
    } catch {
      previewInvoiceMonth = null
    }
  }
  const previewInstallment = amountValue !== null && installmentCount > 0
    ? Math.round((amountValue / installmentCount) * 100) / 100
    : null
  const limit = getMetric(data.summary, summaryLabels.cardLimit)
  const usedLimit = getMetric(data.summary, summaryLabels.cardLimitUsed) ?? totals.usedLimit
  const displayUsedLimit = limit === null && records.length === 0 ? null : usedLimit

  const invoiceGroups = useMemo(() => {
    const groups = new Map<string, CardRecord[]>()
    records.forEach((record) => {
      const current = groups.get(record.invoiceMonth) ?? []
      current.push(record)
      groups.set(record.invoiceMonth, current)
    })
    return [...groups.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([month, items]) => ({
        month,
        items: items.sort((left, right) =>
          cardStatusOrder(left.status) - cardStatusOrder(right.status) ||
          left.installment - right.installment,
        ),
      }))
  }, [records])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (
      !description.trim() ||
      amountValue === null ||
      amountValue <= 0 ||
      !Number.isInteger(installmentCount) ||
      installmentCount < 1 ||
      installmentCount > 200 ||
      closingDay === null
    ) return
    const saved = await onCreate({
      date,
      description: description.trim(),
      category,
      total: amountValue,
      installments: installmentCount,
      observation: observation.trim(),
    })
    if (saved) {
      setDate(localDateKey())
      setDescription('')
      setCategory('Compras')
      setAmount('')
      setInstallments('1')
      setObservation('')
    }
  }

  function confirmInvoicePayment(month: string, items: CardRecord[]) {
    const openItems = items.filter((item) => item.status === 'Aberta')
    const total = openItems.reduce((sum, item) => sum + Math.round(item.installmentAmount * 100) / 100, 0)
    const itemList = openItems.map((item) =>
      `• ${item.description} (${item.installment}/${item.installments}) — ${formatCurrency(item.installmentAmount)}`,
    ).join('\n')
    const confirmed = window.confirm(
      `Marcar como paga a fatura de ${formatMonth(`${month}-01`)}?\n\nTotal: ${formatCurrency(total)}\n\n${itemList}\n\nIsso marcará os gastos vinculados como pagos e descontará o saldo uma única vez. Nenhuma saída nova será criada.`,
    )
    if (confirmed) void onPayInvoice(month)
  }

  return (
    <>
      <section className="page-heading">
        <div>
          <p className="eyebrow">FATURAS E PARCELAS</p>
          <h1>Cartão</h1>
          <p className="heading-subtitle">Acompanhe as faturas sem confundir limite, compras e dinheiro em conta.</p>
        </div>
      </section>

      <section className="panel card-account-panel">
        <div className="card-account-dates">
          <div><span>Próximo fechamento</span><strong>{summaryDateValue(data.summary, summaryLabels.nextClosing, '—')}</strong></div>
          <div><span>Próximo vencimento</span><strong>{summaryDateValue(
            data.summary,
            summaryLabels.nextDue,
            getMetric(data.summary, summaryLabels.dueDay) === null ? 'Configure o vencimento no Resumo' : 'Sem data calculada',
          )}</strong></div>
          <div><span>Fatura aberta (informativo)</span><strong>{openInvoice > 0 ? formatCurrency(openInvoice) : 'Nenhuma fatura aberta'}</strong></div>
          <div><span>Fatura do cartão (a pagar)</span><strong>{formatCurrency(getMetric(data.summary, summaryLabels.creditCard))}</strong></div>
        </div>
        {limit === null ? (
          <p className="card-empty-note">Configure o limite no Resumo para acompanhar o crédito disponível.</p>
        ) : (
          <>
            <CardLimitBar used={displayUsedLimit ?? 0} limit={limit} />
            <p className="card-available">Limite disponível: {formatCurrency(getMetric(data.summary, summaryLabels.cardLimitAvailable))}</p>
          </>
        )}
      </section>

      <div className="card-page-layout">
        <section className="panel card-purchase-panel">
          <div className="panel-heading">
            <div><p className="eyebrow">CADASTRO RÁPIDO</p><h2>Nova compra no cartão</h2></div>
          </div>
          <form className="wish-form" onSubmit={(event) => void submit(event)}>
            <label>Descrição<input value={description} onChange={(event) => setDescription(event.target.value)} required maxLength={120} placeholder="Ex.: eletrodoméstico" /></label>
            <div className="form-grid">
              <label>Categoria<select value={category} onChange={(event) => setCategory(event.target.value)}>{wishCategories.map((item) => <option key={item}>{item}</option>)}</select></label>
              <label>Data da compra<input type="date" value={date} onChange={(event) => setDate(event.target.value)} required /></label>
            </div>
            <div className="form-grid">
              <label>Valor total (R$)<input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" required placeholder="0,00" /></label>
              <label>Parcelas<input type="number" min="1" max="200" step="1" value={installments} onChange={(event) => setInstallments(event.target.value)} required /></label>
            </div>
            <label>Observação<textarea value={observation} onChange={(event) => setObservation(event.target.value)} rows={2} maxLength={300} placeholder="Opcional" /></label>
            <div className="transaction-impact card-impact">
              {previewInvoiceMonth && previewInstallment !== null
                ? `Prévia: ${formatCurrency(previewInstallment)} por parcela · primeira fatura em ${formatMonth(`${previewInvoiceMonth}-01`)}. O valor da parcela será calculado pela planilha.`
                : closingDay === null
                  ? 'Configure o dia de fechamento da fatura no Resumo para calcular a fatura da compra.'
                  : 'Informe um valor e o número de parcelas para ver a prévia.'}
            </div>
            <p className="card-purchase-note">A compra será registrada em Saídas e Cartão. Enquanto não paga, não desconta o saldo real nem a reserva.</p>
            <button className="primary-button form-submit" type="submit" disabled={
              busy ||
              !description.trim() ||
              amountValue === null ||
              amountValue <= 0 ||
              !Number.isInteger(installmentCount) ||
              installmentCount < 1 ||
              installmentCount > 200 ||
              closingDay === null
            }>{busy ? 'Salvando...' : 'Salvar compra'}</button>
          </form>
        </section>

        <section className="panel card-invoices-panel">
          <div className="panel-heading">
            <div><p className="eyebrow">ACOMPANHAMENTO</p><h2>Faturas</h2></div>
            <span className="readonly-badge">{records.length} parcelas</span>
          </div>
          {invoiceGroups.length ? (
            <div className="card-invoice-groups">
              {invoiceGroups.map(({ month, items }) => (
                <section className="card-invoice-group" key={month}>
                  <div className="card-invoice-heading">
                    <h3>{formatMonth(`${month}-01`)}</h3>
                    <strong>{formatCurrency(items.filter((item) => item.status === 'Aberta').reduce((sum, item) => sum + Math.round(item.installmentAmount * 100) / 100, 0))} em aberto</strong>
                  </div>
                  {(['Aberta', 'Futura', 'Paga'] as const).map((status) => {
                    const statusItems = items.filter((item) => item.status === status)
                    if (!statusItems.length) return null
                    return (
                      <div className="card-status-group" key={status}>
                        <div className="card-status-heading"><span className={`status-badge status-${status.toLocaleLowerCase('pt-BR')}`}>{status}</span>
                          {status === 'Aberta' && (
                            <button className="pay-invoice-button" disabled={busy} onClick={() => confirmInvoicePayment(month, statusItems)}>
                              {busy ? 'Atualizando...' : 'Pagar fatura'}
                            </button>
                          )}
                        </div>
                        {statusItems.map((record) => (
                          <article className="card-purchase-row" key={record.rowNumber}>
                            <div><strong>{record.description}</strong><span>{record.category || 'Sem categoria'} · parcela {record.installment}/{record.installments}</span></div>
                            <strong>{formatCurrency(record.installmentAmount)}</strong>
                            <small>Total da compra: {formatCurrency(record.purchaseTotal)}{record.origin ? ` · ${record.origin}` : ''}</small>
                            {record.closingDate && <small>Fechamento: {formatDate(record.closingDate)}</small>}
                            {record.dueDate
                              ? <small>Vencimento: {formatDate(record.dueDate)}</small>
                              : <small>Vencimento: Configure o vencimento no Resumo</small>}
                            {cleanCardObservation(record.observation) && <small>{cleanCardObservation(record.observation)}</small>}
                          </article>
                        ))}
                      </div>
                    )
                  })}
                </section>
              ))}
            </div>
          ) : <div className="empty-state large-empty"><span aria-hidden="true">▤</span><p>Nenhuma compra no cartão registrada.</p></div>}
        </section>
      </div>
    </>
  )
}

function TransactionFormPage({
  busy,
  initial,
  onBack,
  onSave,
}: {
  busy: boolean
  initial?: Transaction
  onBack: () => void
  onSave: (kind: TransactionKind, draft: TransactionDraft) => Promise<boolean>
}) {
  const isCardExpense = initial?.kind === 'expense' && initial.method === 'Cartão de crédito'
  const [kind, setKind] = useState<TransactionKind>(initial?.kind ?? 'income')
  const [date, setDate] = useState(initial ? toDateInput(initial.date) : localDateKey())
  const [description, setDescription] = useState(initial ? displayTransactionDescription(initial) : '')
  const [category, setCategory] = useState(initial?.category ?? 'Renda')
  const [amount, setAmount] = useState(initial?.amount === null || initial?.amount === undefined ? '' : String(initial.amount).replace('.', ','))
  const [method, setMethod] = useState(initial?.method || 'Pix')
  const [settled, setSettled] = useState(initial?.settled ?? true)
  const [observation, setObservation] = useState(initial ? cleanCardObservation(initial.observation) : '')
  const parsedAmount = parseCurrency(amount)
  const isIncome = kind === 'income'
  const methods = isIncome
    ? ['Pix', 'Transferência', 'Dinheiro', 'Depósito', 'Outro']
    : paymentMethods
  const categories = initial?.category && !wishCategories.includes(initial.category)
    ? [initial.category, ...wishCategories]
    : wishCategories
  const availableMethods = initial?.method && !methods.includes(initial.method)
    ? [initial.method, ...methods]
    : methods
  const editing = Boolean(initial)
  const isCreditCardMethod = !isIncome && method === 'Cartão de crédito'

  function changeKind(next: TransactionKind) {
    setKind(next)
    setCategory(next === 'income' ? 'Renda' : 'Alimentação')
    setMethod('Pix')
    setSettled(true)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!description.trim() || parsedAmount === null || parsedAmount <= 0) return
    const saved = await onSave(kind, {
      date,
      description: description.trim(),
      category,
      amount: parsedAmount,
      method,
      settled,
      observation: observation.trim(),
    })
    if (saved && !editing) {
      setDescription('')
      setAmount('')
      setObservation('')
      setDate(localDateKey())
    }
  }

  return (
    <>
      <section className="page-heading">
        <div>
          <p className="eyebrow">{editing ? 'ALTERAR REGISTRO' : 'NOVO REGISTRO'}</p>
          <h1>{editing ? 'Editar lançamento' : 'Novo lançamento'}</h1>
          <p className="heading-subtitle">{editing ? 'Atualize os dados deste lançamento.' : 'Registre uma entrada ou uma saída.'}</p>
        </div>
        <button className="secondary-button" onClick={onBack}>Voltar</button>
      </section>

      {!editing && (
        <div className="transaction-tabs" role="tablist" aria-label="Tipo de lançamento">
          <button className={isIncome ? 'transaction-tab selected' : 'transaction-tab'} role="tab" aria-selected={isIncome} onClick={() => changeKind('income')}>
            <span aria-hidden="true">↙</span> Entrada
          </button>
          <button className={!isIncome ? 'transaction-tab selected' : 'transaction-tab'} role="tab" aria-selected={!isIncome} onClick={() => changeKind('expense')}>
            <span aria-hidden="true">↗</span> Saída
          </button>
        </div>
      )}

      <section className="panel transaction-form-panel standalone-transaction-form">
        <div className="panel-heading">
          <div><p className="eyebrow">{isIncome ? 'DINHEIRO QUE ENTRA' : 'DINHEIRO QUE SAI'}</p><h2>{editing ? 'Dados do lançamento' : isIncome ? 'Nova entrada' : 'Nova saída'}</h2></div>
          <span className={isIncome ? 'type-tag income-tag' : 'type-tag expense-tag'}>{isIncome ? 'Entrada' : 'Saída'}</span>
        </div>
        <form className="wish-form transaction-form" onSubmit={(event) => void submit(event)}>
          <div className="form-grid">
            <label>Data<input type="date" value={date} onChange={(event) => setDate(event.target.value)} required /></label>
            <label>Valor (R$)<input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" required placeholder="0,00" /></label>
          </div>
          <label>Descrição<input value={description} onChange={(event) => setDescription(event.target.value)} required maxLength={120} placeholder={isIncome ? 'Ex.: salário, venda, reembolso' : 'Ex.: mercado, transporte, conta'} /></label>
          <div className="form-grid">
            <label>Categoria<select value={category} onChange={(event) => setCategory(event.target.value)}>{categories.map((item) => <option key={item}>{item}</option>)}</select></label>
            <label>{isIncome ? 'Forma de recebimento' : 'Forma de pagamento'}<select value={method} disabled={isCardExpense} onChange={(event) => {
              setMethod(event.target.value)
              if (!isIncome && event.target.value === 'Cartão de crédito') setSettled(false)
            }}>{availableMethods.map((item) => <option key={item}>{item}</option>)}</select></label>
          </div>
          <label className="settled-field">
            {isIncome ? 'Recebido?' : 'Pago?'}
            <select value={settled ? 'Sim' : 'Não'} disabled={isCardExpense || isCreditCardMethod} onChange={(event) => setSettled(event.target.value === 'Sim')}>
              <option value="Sim">Sim</option><option value="Não">Não</option>
            </select>
          </label>
          <label>Observação<textarea value={observation} onChange={(event) => setObservation(event.target.value)} rows={2} maxLength={300} placeholder="Opcional" /></label>
          <div className={isIncome && !settled ? 'transaction-impact neutral-impact' : !isIncome && method === 'Cartão de crédito' && !settled ? 'transaction-impact card-impact' : 'transaction-impact'}>
            {isIncome
              ? settled ? 'Como foi recebido, o valor será somado ao saldo real no Santander.' : 'Entrada pendente: o saldo real no Santander não muda até o recebimento.'
              : method === 'Cartão de crédito' && !settled
                ? 'Cartão ainda não pago: o lançamento não reduz o saldo agora.'
                : settled ? 'Como foi pago, o valor será descontado do saldo real no Santander.' : 'Saída pendente: o saldo real no Santander não muda até o pagamento.'}
          </div>
          {!isIncome && (
            <p className="invoice-guidance">
              Pagamento de fatura não deve ser lançado como uma nova saída: marque os gastos do cartão já existentes como pagos e desconte somente o valor pago.
            </p>
          )}
          <button className="primary-button form-submit" type="submit" disabled={busy || !description.trim() || parsedAmount === null || parsedAmount <= 0}>
            {busy ? 'Salvando...' : editing ? 'Salvar alterações' : `Salvar ${isIncome ? 'entrada' : 'saída'}`}
          </button>
        </form>
      </section>
    </>
  )
}

function TransactionDetailPage({
  transaction,
  busy,
  onBack,
  onEdit,
  onDelete,
}: {
  transaction: Transaction
  busy: boolean
  onBack: () => void
  onEdit: () => void
  onDelete: () => void
}) {
  const isIncome = transaction.kind === 'income'
  const isCardExpense = !isIncome && transaction.method === 'Cartão de crédito'
  function confirmDelete() {
    const description = displayTransactionDescription(transaction)
    const scope = isCardExpense && transaction.cardInstallments && transaction.cardInstallments > 1
      ? ' A compra inteira e todas as parcelas vinculadas serão removidas.'
      : ''
    if (window.confirm(`Excluir “${description}”?${scope} Esta ação não pode ser desfeita.`)) onDelete()
  }

  return (
    <>
      <section className="page-heading">
        <div><p className="eyebrow">DETALHES DO REGISTRO</p><h1>{displayTransactionDescription(transaction)}</h1><p className="heading-subtitle">{isIncome ? 'Entrada' : isCardExpense ? 'Compra no cartão' : 'Saída'}{transaction.cardInstallment && transaction.cardInstallments ? ` · parcela ${transaction.cardInstallment}/${transaction.cardInstallments}` : ''} · linha {transaction.rowNumber} da planilha</p></div>
        <button className="secondary-button" onClick={onBack}>Voltar ao histórico</button>
      </section>
      <section className="panel transaction-detail-panel">
        {transaction.observation.includes('Origem: aba Abastecimentos') && (
          <p className="transaction-caution" role="note">Este lançamento está vinculado a um abastecimento. Alterá-lo ou excluí-lo aqui não modifica o registro na aba Abastecimentos.</p>
        )}
        {isCardExpense && transaction.cardReference && (
          <p className="transaction-caution" role="note">
            Esta compra está vinculada à aba Cartão. Editar altera todas as parcelas; o pagamento da fatura deve ser feito na tela Cartão.
          </p>
        )}
        {isCardExpense && !transaction.cardReference && (
          <p className="transaction-caution" role="note">Este gasto de cartão não tem vínculo com a aba Cartão. Corrija a planilha antes de alterá-lo para evitar divergência.</p>
        )}
        <div className="transaction-detail-amount">
          <span className={isIncome ? 'type-tag income-tag' : 'type-tag expense-tag'}>{isIncome ? 'Entrada' : 'Saída'}</span>
          <strong className={isIncome ? 'amount-income' : 'amount-expense'}>{formatCurrency(transaction.amount)}</strong>
        </div>
        <dl className="transaction-detail-grid">
          <div><dt>Data</dt><dd>{formatDate(transaction.date)}</dd></div>
          <div><dt>Categoria</dt><dd>{transaction.category || '—'}</dd></div>
          <div><dt>{isIncome ? 'Forma de recebimento' : 'Forma de pagamento'}</dt><dd>{transaction.method || '—'}</dd></div>
          <div><dt>{isIncome ? 'Recebido' : 'Pago'}</dt><dd>{transaction.settled ? 'Sim' : 'Não'}</dd></div>
          <div className="transaction-detail-observation"><dt>Observação</dt><dd>{cleanCardObservation(transaction.observation) || '—'}</dd></div>
        </dl>
        <div className="transaction-detail-actions">
          {(!isCardExpense || transaction.cardReference) && (
            <>
              <button className="secondary-button" onClick={onEdit} disabled={busy}>Editar lançamento</button>
              <button className="delete-button" onClick={confirmDelete} disabled={busy}>{busy ? 'Excluindo...' : 'Excluir lançamento'}</button>
            </>
          )}
        </div>
      </section>
    </>
  )
}

function toDateInput(value: string): string {
  const date = parseDate(value)
  if (!date) return ''
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function dateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function summaryDateValue(rows: SheetRows, label: string, emptyMessage: string): string {
  const value = findSummaryValue(rows, label)
  if (!value?.trim()) return emptyMessage
  const date = parseDate(value)
  return date ? formatDate(value) : value
}

function cardStatusOrder(status: CardRecord['status']): number {
  return status === 'Aberta' ? 0 : status === 'Futura' ? 1 : 2
}

function cleanCardObservation(value: string): string {
  return value.replace(/(?:^|\s*\|\s*)NexaCardRef=[a-z0-9]+:\d+\/\d+/gi, '').trim()
}

function displayTransactionDescription(transaction: Transaction): string {
  return transaction.cardReference
    ? transaction.description.replace(/\s+\(\d+\/\d+\)$/, '')
    : transaction.description
}

function FuelingsPage({
  data,
  busy,
  onSave,
}: {
  data: SpreadsheetData
  busy: boolean
  onSave: (draft: FuelingDraft) => Promise<boolean>
}) {
  const [date, setDate] = useState(localDateKey())
  const [odometer, setOdometer] = useState('')
  const [liters, setLiters] = useState('')
  const [total, setTotal] = useState('')
  const [station, setStation] = useState('')
  const [paymentMethod, setPaymentMethod] = useState<ExpensePayment>('Pix')
  const [observation, setObservation] = useState('')
  const records = useMemo(() => readFuelings(data.abastecimentos), [data.abastecimentos])
  const metrics = useMemo(
    () => summarizeFuelings(records, localDateKey().slice(0, 7)),
    [records],
  )
  const amountValue = parseCurrency(total)
  const odometerValue = odometer.trim() ? parseCurrency(odometer) : null
  const litersValue = liters.trim() ? parseCurrency(liters) : null
  const optionalFieldsInvalid =
    (odometer.trim() !== '' && (odometerValue === null || odometerValue < 0)) ||
    (liters.trim() !== '' && (litersValue === null || litersValue <= 0))

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (amountValue === null || amountValue <= 0 || optionalFieldsInvalid) return
    const saved = await onSave({
      date,
      odometerKm: odometerValue,
      liters: litersValue,
      total: amountValue,
      station: station.trim(),
      paymentMethod,
      observation: observation.trim(),
    })
    if (saved) {
      setDate(localDateKey())
      setOdometer('')
      setLiters('')
      setTotal('')
      setStation('')
      setPaymentMethod('Pix')
      setObservation('')
    }
  }

  const chartRecords = records.filter((record) => record.pricePerLiter !== null).slice(0, 8).reverse()

  return (
    <>
      <section className="page-heading">
        <div>
          <p className="eyebrow">SEU CARRO, SEUS CUSTOS</p>
          <h1>Abastecimentos</h1>
          <p className="heading-subtitle">Acompanhe consumo e gastos, abastecimento por abastecimento.</p>
        </div>
      </section>

      <section className="fuel-metrics-grid" aria-label="Indicadores de abastecimento">
        <MetricCard title="Gasto este mês" value={metrics.monthlySpend} detail="Gasolina no mês atual" />
        <FuelMetricCard title="Litros este mês" value={metrics.monthlyLiters} suffix="L" detail="Abastecimentos com litros informados" />
        <MetricCard title="Preço médio por litro" value={metrics.averagePricePerLiter} detail="Média dos preços calculados" />
        <FuelMetricCard title="Consumo médio" value={metrics.averageConsumption} suffix="km/L" detail="Somente registros calculados" />
        <MetricCard title="Custo médio por km" value={metrics.averageCostPerKm} detail="Somente registros calculados" />
        <FuelMetricCard title="Último odômetro" value={metrics.latestOdometer} suffix="km" detail="Leitura mais recente disponível" />
      </section>

      <div className="fuelings-layout">
        <section className="panel fueling-form-panel">
          <div className="panel-heading">
            <div><p className="eyebrow">NOVO REGISTRO</p><h2>Cadastrar abastecimento</h2></div>
          </div>
          <form className="wish-form fueling-form" onSubmit={(event) => void submit(event)}>
            <div className="form-grid">
              <label>Data<input type="date" value={date} onChange={(event) => setDate(event.target.value)} required /></label>
              <label>Valor total (R$)<input value={total} onChange={(event) => setTotal(event.target.value)} inputMode="decimal" required placeholder="0,00" /></label>
            </div>
            <div className="form-grid">
              <label>Odômetro (km)<span className="optional-label">Opcional</span><input value={odometer} onChange={(event) => setOdometer(event.target.value)} inputMode="decimal" placeholder="Ex.: 45.230" /></label>
              <label>Litros<span className="optional-label">Opcional</span><input value={liters} onChange={(event) => setLiters(event.target.value)} inputMode="decimal" placeholder="Ex.: 35,5" /></label>
            </div>
            <label>Posto<input value={station} onChange={(event) => setStation(event.target.value)} maxLength={100} placeholder="Nome do posto" /></label>
            <label>Forma de pagamento
              <select value={paymentMethod} onChange={(event) => setPaymentMethod(event.target.value as ExpensePayment)}>
                {paymentMethods.map((method) => <option key={method}>{method}</option>)}
              </select>
            </label>
            <label>Observação<textarea value={observation} onChange={(event) => setObservation(event.target.value)} rows={2} maxLength={300} placeholder="Opcional" /></label>

            {optionalFieldsInvalid && <p className="field-error" role="alert">Odômetro deve ser zero ou maior, e litros devem ser maiores que zero.</p>}
            <div className={paymentMethod === 'Cartão de crédito' ? 'transaction-impact card-impact' : 'transaction-impact'}>
              {paymentMethod === 'Cartão de crédito'
                ? 'Também será registrado em Saídas como Transporte e não reduzirá o saldo enquanto não pago.'
                : 'Também será registrado em Saídas como Transporte e descontado do saldo real no Santander.'}
            </div>
            <button className="primary-button form-submit" type="submit" disabled={busy || amountValue === null || amountValue <= 0 || optionalFieldsInvalid}>
              {busy ? 'Salvando...' : 'Salvar abastecimento'}
            </button>
            <p className="formula-note">Preço por litro, quilômetros rodados, consumo e custo por km são calculados pela planilha.</p>
          </form>
        </section>

        <section className="panel fueling-history-panel">
          <div className="panel-heading">
            <div><p className="eyebrow">HISTÓRICO</p><h2>Abastecimentos recentes</h2></div>
            <span className="readonly-badge">{records.length} registros</span>
          </div>
          {chartRecords.length > 1 && <FuelPriceChart records={chartRecords} />}
          {records.length ? (
            <div className="fueling-table-wrap">
              <table className="fueling-table">
                <thead>
                  <tr>
                    <th>Data</th><th>Posto</th><th>Total</th><th>Litros</th><th>Preço/L</th>
                    <th>Odômetro</th><th>Km rodados</th><th>Consumo</th><th>Custo/km</th><th>Pagamento</th>
                  </tr>
                </thead>
                <tbody>
                  {records.map((record) => (
                    <tr key={`${record.rowNumber}-${record.date}`}>
                      <td>{formatDate(record.date)}</td>
                      <td>{record.station || '—'}{record.observation && <small className="fuel-observation">{record.observation}</small>}</td>
                      <td>{formatCurrency(record.total)}</td>
                      <td>{formatQuantity(record.liters, 'L')}</td>
                      <td>{formatCurrency(record.pricePerLiter)}</td>
                      <td>{formatQuantity(record.odometerKm, 'km')}</td>
                      <td>{formatQuantity(record.kilometersDriven, 'km')}</td>
                      <td>{formatQuantity(record.consumptionKmPerLiter, 'km/L')}</td>
                      <td>{formatCurrency(record.costPerKm)}</td>
                      <td>{record.paymentMethod || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <div className="empty-state large-empty"><span aria-hidden="true">⛽</span><p>Nenhum abastecimento registrado ainda.</p></div>}
        </section>
      </div>
    </>
  )
}

function FuelMetricCard({ title, value, suffix, detail }: { title: string; value: number | null; suffix: string; detail: string }) {
  return (
    <article className="metric-card">
      <div className="metric-label"><span className="metric-dot" />{title}</div>
      <div className="metric-value">{formatQuantity(value, suffix)}</div>
      <div className="metric-detail">{detail}</div>
    </article>
  )
}

function FuelPriceChart({ records }: { records: FuelingRecord[] }) {
  const maximum = Math.max(...records.map((record) => record.pricePerLiter ?? 0))
  return (
    <section className="fuel-price-chart" aria-label="Preço por litro ao longo dos abastecimentos">
      <h3>Preço por litro</h3>
      <div className="fuel-chart-bars">
        {records.map((record) => {
          const price = record.pricePerLiter ?? 0
          const height = maximum > 0 ? Math.max(8, (price / maximum) * 100) : 0
          return (
            <div className="fuel-chart-column" key={`${record.rowNumber}-${record.date}`} title={`${formatDate(record.date)} · ${formatCurrency(price)}/L`}>
              <strong>{formatCurrency(price)}</strong>
              <span className="fuel-chart-bar" style={{ height: `${height}%` }} />
              <small>{formatDate(record.date).slice(0, 5)}</small>
            </div>
          )
        })}
      </div>
    </section>
  )
}

function WishesPage({
  data,
  wishes,
  busy,
  onCreate,
  onApprove,
  onReject,
}: {
  data: SpreadsheetData
  wishes: Wish[]
  busy: boolean
  onCreate: (draft: WishDraft) => Promise<void>
  onApprove: (wish: Wish) => void
  onReject: (wish: Wish) => void
}) {
  const [date, setDate] = useState(localDateKey())
  const [description, setDescription] = useState('')
  const [amount, setAmount] = useState('')
  const [location, setLocation] = useState('')
  const [category, setCategory] = useState('Compras')
  const [observation, setObservation] = useState('')
  const free = getMetric(data.summary, summaryLabels.freeBalance)
  const surplus = getMetric(data.summary, summaryLabels.realSurplus)
  const numericAmount = parseCurrency(amount)
  const afterFree = free !== null && numericAmount !== null ? free - numericAmount : null
  const afterSurplus = surplus !== null && numericAmount !== null ? surplus - numericAmount : null
  const sortedWishes = [...wishes].sort((left, right) => {
    const order: Record<WishStatus, number> = { Pendente: 0, Aprovado: 1, 'Não aprovado': 2 }
    return order[left.status] - order[right.status] || dateTimestamp(right.date) - dateTimestamp(left.date)
  })

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!description.trim() || numericAmount === null || numericAmount <= 0) return
    await onCreate({
      date,
      description: description.trim(),
      amount: numericAmount,
      location: location.trim(),
      category,
      observation: observation.trim(),
    })
    setDescription('')
    setAmount('')
    setLocation('')
    setObservation('')
  }

  return (
    <>
      <section className="page-heading">
        <div><p className="eyebrow">ESCOLHAS COM CLAREZA</p><h1>Vontades</h1><p className="heading-subtitle">Simule o impacto antes de decidir.</p></div>
        <div className="month-pill"><span className="calendar-icon">✳</span><span>{wishes.filter((wish) => wish.status === 'Pendente').length} pendentes</span></div>
      </section>

      <div className="wishes-layout">
        <section className="panel wish-form-panel">
          <div className="panel-heading">
            <div><p className="eyebrow">PAUSA PARA PENSAR</p><h2>Nova vontade</h2></div>
          </div>
          <form className="wish-form" onSubmit={(event) => void submit(event)}>
            <label>O que você quer gastar?<input value={description} onChange={(event) => setDescription(event.target.value)} required maxLength={120} placeholder="Ex.: um jantar especial" /></label>
            <div className="form-grid">
              <label>Valor (R$)<input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" required placeholder="0,00" /></label>
              <label>Data<input type="date" value={date} onChange={(event) => setDate(event.target.value)} required /></label>
            </div>
            <div className="form-grid">
              <label>Local<input value={location} onChange={(event) => setLocation(event.target.value)} maxLength={100} placeholder="Onde pretende comprar?" /></label>
              <label>Categoria<select value={category} onChange={(event) => setCategory(event.target.value)}>{wishCategories.map((item) => <option key={item}>{item}</option>)}</select></label>
            </div>
            <label>Observação<textarea value={observation} onChange={(event) => setObservation(event.target.value)} rows={2} maxLength={300} placeholder="Opcional" /></label>

            <div className="simulator">
              <div className="simulator-title"><span aria-hidden="true">↗</span><strong>Simulação, sem gravar</strong></div>
              {numericAmount !== null && numericAmount > 0 ? (
                <>
                  <div className="simulator-values">
                    <span>Livre depois <strong>{formatCurrency(afterFree)}</strong></span>
                    <span>Sobra depois <strong>{formatCurrency(afterSurplus)}</strong></span>
                  </div>
                  <p className={afterFree !== null && afterFree < 0 ? 'reserve-warning' : 'reserve-ok'}>
                    {afterFree !== null && afterFree < 0
                      ? 'Este valor ultrapassa o livre e mexeria na reserva.'
                      : 'Esta vontade não mexe na reserva.'}
                  </p>
                </>
              ) : <p>Informe um valor para simular o impacto no livre e na sobra.</p>}
            </div>
            <button className="primary-button form-submit" type="submit" disabled={busy || !description.trim() || numericAmount === null || numericAmount <= 0}>
              {busy ? 'Salvando...' : 'Salvar vontade'}
            </button>
          </form>
        </section>

        <section className="panel all-wishes-panel">
          <div className="panel-heading">
            <div><p className="eyebrow">ACOMPANHAMENTO</p><h2>Suas vontades</h2></div>
            <span className="readonly-badge">{wishes.length} no total</span>
          </div>
          {sortedWishes.length ? (
            <div className="full-wish-list">
              {sortedWishes.map((wish) => (
                <article className="full-wish-card" key={wish.identity}>
                  <div className="full-wish-heading">
                    <div><h3>{wish.description}</h3><span>{formatCurrency(wish.amount)}</span></div>
                    <span className={`status-badge status-${statusClass(wish.status)}`}>{wish.status}</span>
                  </div>
                  <div className="full-wish-details">
                    <span>{formatDate(wish.date)}</span>
                    {wish.location && <span>{wish.location}</span>}
                    {wish.category && <span>{wish.category}</span>}
                  </div>
                  <div className="wish-verdict-details">
                    <span>Livre depois <strong>{formatCurrency(parseCurrency(wish.freeAfter))}</strong></span>
                    <span>Veredito <strong>{wish.verdict || '—'}</strong></span>
                    <span>Observação <strong>{wish.observation || '—'}</strong></span>
                  </div>
                  {wish.status === 'Pendente' && (
                    <div className="wish-actions">
                      <button className="reject-button" onClick={() => onReject(wish)} disabled={busy}>Não aprovar</button>
                      <button className="approve-button" onClick={() => onApprove(wish)} disabled={busy}>Aprovar</button>
                    </div>
                  )}
                </article>
              ))}
            </div>
          ) : <div className="empty-state large-empty"><span aria-hidden="true">✳</span><p>Nenhuma vontade cadastrada.</p></div>}
        </section>
      </div>
    </>
  )
}

function SettingsPage({
  settings,
  permission,
  onChange,
  onToggleNotifications,
}: {
  settings: AppSettings
  permission: NotificationPermission | 'unsupported'
  onChange: (settings: AppSettings | ((current: AppSettings) => AppSettings)) => void
  onToggleNotifications: () => void
}) {
  const update = (patch: Partial<AppSettings>) => onChange((current) => ({ ...current, ...patch }))
  return (
    <>
      <section className="page-heading">
        <div><p className="eyebrow">DO SEU JEITO</p><h1>Configurações</h1><p className="heading-subtitle">Escolha quais avisos quer receber.</p></div>
      </section>
      <section className="panel settings-panel">
        <div className="settings-group">
          <div className="settings-heading"><h2>Notificações do navegador</h2><p>São opcionais e só funcionam com a NexaFinanças aberta. O app mobile continua sendo sua opção para avisos com tudo fechado.</p></div>
          <button className="secondary-button" onClick={onToggleNotifications}>
            {settings.notificationsEnabled ? 'Desativar notificações' : 'Ativar notificações'}
          </button>
          {permission === 'denied' && <p className="permission-note">A permissão foi negada no navegador. Você ainda verá os avisos dentro da página.</p>}
          {permission === 'unsupported' && <p className="permission-note">Este navegador não oferece notificações. Os avisos aparecerão dentro da página.</p>}
        </div>
        <div className="settings-group">
          <SettingToggle title="Aviso de ritmo do dia" description="Um aviso diário com o ritmo recomendado e o livre atual." checked={settings.dailyRhythmEnabled} onChange={(checked) => update({ dailyRhythmEnabled: checked })} />
          <SettingToggle title="Lembrete no fim do dia" description="Depois das 20h, lembra de lançar gastos se nenhum lançamento foi feito pela web hoje." checked={settings.endOfDayReminderEnabled} onChange={(checked) => update({ endOfDayReminderEnabled: checked })} />
        </div>
        <div className="settings-group settings-fields">
          <label>Limite do alerta de livre baixo
            <span className="input-with-prefix"><span>R$</span><input type="number" min="1" step="1" value={settings.lowBalanceLimit} onChange={(event) => update({ lowBalanceLimit: Math.max(1, Number(event.target.value) || ALERTA_LIVRE_MINIMO) })} /></span>
            <small>Alerta ao cruzar para abaixo desse valor. Rearma ao voltar a R$ {formatCurrency(ALERTA_LIVRE_REARMAR)}.</small>
          </label>
          <label>Intervalo de sincronização
            <span className="input-with-suffix"><input type="number" min="15" max="3600" step="5" value={settings.pollingSeconds} onChange={(event) => update({ pollingSeconds: Math.max(15, Math.min(3600, Number(event.target.value) || 30)) })} /><span>segundos</span></span>
            <small>Mínimo de 15 segundos para proteger a cota da Sheets API.</small>
          </label>
        </div>
        <p className="settings-saved">As preferências são salvas somente neste navegador. Tokens e dados financeiros não são armazenados aqui.</p>
      </section>
    </>
  )
}

function SettingToggle({ title, description, checked, onChange }: { title: string; description: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="setting-toggle">
      <span><strong>{title}</strong><small>{description}</small></span>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="toggle-track" aria-hidden="true" />
    </label>
  )
}

function MetricCard({ title, value, detail, prominent = false, emptyMessage }: { title: string; value: number | null; detail: string; prominent?: boolean; emptyMessage?: string }) {
  return (
    <article className={prominent ? 'metric-card metric-primary' : 'metric-card'}>
      <div className="metric-label"><span className="metric-dot" />{title}</div>
      <div className={value === null ? 'metric-value metric-empty-value' : 'metric-value'}>{value === null ? emptyMessage ?? '—' : formatCurrency(value)}</div>
      <div className="metric-detail">{detail}</div>
    </article>
  )
}

function SummaryTextCard({ title, value, emptyMessage = '—' }: { title: string; value: string | undefined; emptyMessage?: string }) {
  const parsedDate = parseDate(value)
  const displayedValue = parsedDate ? formatDate(value) : value?.trim() || emptyMessage
  return (
    <article className="metric-card">
      <div className="metric-label"><span className="metric-dot" />{title}</div>
      <div className="metric-value summary-text-value">{displayedValue}</div>
      <div className="metric-detail">Conforme o Resumo da planilha</div>
    </article>
  )
}

function CardLimitBar({ used, limit }: { used: number; limit: number }) {
  const percentage = limit > 0 ? Math.max(0, Math.min(100, (used / limit) * 100)) : 0
  return (
    <div className="card-limit-progress">
      <div><span>Limite utilizado</span><strong>{formatCurrency(used)} de {formatCurrency(limit)}</strong></div>
      <progress value={percentage} max={100} aria-label={`Limite do cartão utilizado: ${Math.round(percentage)} por cento`} />
    </div>
  )
}

function TransactionList({ title, items, variant }: { title: string; items: Transaction[]; variant: 'income' | 'expense' }) {
  return (
    <div className="transaction-list">
      <div className="transaction-list-title"><span className={`transaction-dot ${variant}`} />{title}</div>
      {items.length ? items.map((item, index) => (
        <div className="transaction-row" key={`${item.description}-${item.date}-${index}`}>
          <div className={`transaction-icon ${variant}`}>{variant === 'income' ? '↙' : '↗'}</div>
          <div className="transaction-info"><strong>{item.description}</strong><span>{formatDate(item.date)}{item.category ? ` · ${item.category}` : ''}</span></div>
          <strong className={variant === 'income' ? 'amount-income' : 'amount-expense'}>{variant === 'income' ? '+' : '−'}{formatCurrency(item.amount)}</strong>
        </div>
      )) : <p className="list-empty">Nenhum lançamento encontrado.</p>}
    </div>
  )
}

function getTransactions(rows: SheetRows, kind: TransactionKind): Transaction[] {
  return rows.slice(1)
    .map((row, index) => {
      const marker = row[6]?.match(/NexaCardRef=([a-z0-9]+):(\d+)\/(\d+)/i)
      return {
        kind,
        rowNumber: index + 2,
        date: row[0] ?? '',
        description: row[1]?.trim() ?? '',
        category: row[2] ?? '',
        amount: parseCurrency(row[3]),
        method: row[4] ?? '',
        settled: row[5]?.trim().toLocaleLowerCase('pt-BR') === 'sim',
        observation: row[6] ?? '',
        rawValues: Array.from({ length: 7 }, (_, cellIndex) => row[cellIndex] ?? ''),
        cardReference: marker?.[1] ?? null,
        cardInstallment: marker ? Number(marker[2]) : null,
        cardInstallments: marker ? Number(marker[3]) : null,
      }
    })
    .filter((transaction) => Boolean(transaction.description))
    .sort((left, right) => dateTimestamp(right.date) - dateTimestamp(left.date))
}

function getMetric(rows: SheetRows, label: string): number | null {
  return parseCurrency(findSummaryValue(rows, label))
}

function summaryHint(rows: SheetRows, label: string): string {
  const row = rows.find((candidate) => normalize(candidate[1] ?? '') === normalize(label))
  return row?.[3]?.trim() ?? ''
}

function loadSettings(): AppSettings {
  try {
    const value = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? 'null') as Partial<AppSettings> | null
    return {
      ...initialSettings,
      ...value,
      lowBalanceLimit: Math.max(1, Number(value?.lowBalanceLimit) || ALERTA_LIVRE_MINIMO),
      pollingSeconds: Math.max(15, Math.min(3600, Number(value?.pollingSeconds) || 30)),
    }
  } catch {
    return initialSettings
  }
}

function localStorageValue(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function dateTimestamp(value: string): number {
  return parseDate(value)?.getTime() ?? 0
}

function statusClass(status: WishStatus): string {
  if (status === 'Pendente') return 'pending'
  return status === 'Aprovado' ? 'approved' : 'rejected'
}

function screenTitle(screen: Screen): string {
  if (screen === 'transactions' || screen === 'transaction-detail') return 'Lançamentos'
  if (screen === 'transaction-new') return 'Novo lançamento'
  if (screen === 'transaction-edit') return 'Editar lançamento'
  if (screen === 'card') return 'Cartão'
  if (screen === 'fuelings') return 'Abastecimentos'
  if (screen === 'wishes') return 'Vontades'
  if (screen === 'settings') return 'Configurações'
  return 'Visão geral'
}

function LoadingScreen() {
  return (
    <main className="loading-page" role="status">
      <div className="brand-mark" aria-hidden="true">n</div><div className="loading-spinner" />
      <h1>Buscando seu panorama</h1><p>Estamos lendo sua planilha com segurança.</p>
    </main>
  )
}

function GoogleGlyph() {
  return <svg aria-hidden="true" viewBox="0 0 48 48" className="google-glyph"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5Z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94a11.06 11.06 0 0 1-4.8 7.26l7.73 6C44.38 38.08 47 31.89 47 24.55Z"/><path fill="#FBBC05" d="M10.53 28.59a14.39 14.39 0 0 1 0-9.18l-7.98-6.2a23.92 23.92 0 0 0 0 21.58l7.98-6.2Z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.9-5.8l-7.73-6c-2.14 1.44-4.89 2.3-8.17 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48Z"/></svg>
}
