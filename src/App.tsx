import { useCallback, useEffect, useMemo, useState } from 'react'
import { AuthenticationRequiredError, clearGoogleToken, signInWithGoogle } from './services/googleAuth'
import { readSpreadsheet, type SheetRows, type SpreadsheetData } from './services/sheets'
import { findSummaryValue } from './lib/summary'
import { formatCurrency, formatDate, formatMonth, parseCurrency } from './lib/parsing'

interface Transaction {
  date: string
  description: string
  category: string
  amount: number | null
}

interface Wish {
  date: string
  description: string
  amount: number | null
  location: string
  category: string
  freeAfter: string
  verdict: string
}

const summaryLabels = {
  month: 'Mês escolhido',
  income: 'Entradas no mês',
  expenses: 'Saídas no mês',
  monthlyBalance: 'Saldo do mês',
  realBalance: 'Saldo real no Santander',
  creditCard: 'Fatura do cartão (a pagar)',
  realSurplus: 'Sobra real',
  reserve: 'Reserva (intocável)',
  freeBalance: 'Livre real',
  dailyPace: 'Ritmo do livre por dia',
} as const

export default function App() {
  const [authenticated, setAuthenticated] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [data, setData] = useState<SpreadsheetData | null>(null)
  const [lastSynced, setLastSynced] = useState<Date | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const nextData = await readSpreadsheet()
      setData(nextData)
      setLastSynced(new Date())
    } catch (cause) {
      if (cause instanceof AuthenticationRequiredError) {
        clearGoogleToken()
        setAuthenticated(false)
        setError(cause.message)
      } else {
        setError(cause instanceof Error ? cause.message : 'Ocorreu um erro ao ler a planilha.')
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (authenticated) void refresh()
  }, [authenticated, refresh])

  async function handleSignIn() {
    setConnecting(true)
    setError('')
    try {
      await signInWithGoogle()
      setAuthenticated(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível entrar com o Google.')
    } finally {
      setConnecting(false)
    }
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

  if (loading && !data) {
    return <LoadingScreen />
  }

  if (!data) {
    return (
      <main className="error-page">
        <div className="brand-mark" aria-hidden="true">n</div>
        <h1>Não conseguimos carregar seu painel</h1>
        <p>{error || 'Confira a conexão e tente novamente.'}</p>
        <button className="primary-button" onClick={() => void refresh()}>Tentar novamente</button>
        <button className="text-button" onClick={() => { clearGoogleToken(); setAuthenticated(false) }}>Voltar ao login</button>
      </main>
    )
  }

  return (
    <Dashboard
      data={data}
      error={error}
      lastSynced={lastSynced}
      loading={loading}
      onRefresh={() => void refresh()}
      onSignOut={() => { clearGoogleToken(); setAuthenticated(false) }}
    />
  )
}

function Dashboard({
  data,
  error,
  lastSynced,
  loading,
  onRefresh,
  onSignOut,
}: {
  data: SpreadsheetData
  error: string
  lastSynced: Date | null
  loading: boolean
  onRefresh: () => void
  onSignOut: () => void
}) {
  const metric = (label: string) => parseCurrency(findSummaryValue(data.summary, label))
  const month = findSummaryValue(data.summary, summaryLabels.month)
  const pendingWishes = useMemo(() => getPendingWishes(data.wishes), [data.wishes])
  const latestEntries = useMemo(() => getTransactions(data.entries).slice(0, 4), [data.entries])
  const latestExpenses = useMemo(() => getTransactions(data.expenses).slice(0, 4), [data.expenses])

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="sidebar-brand" href="#" aria-label="NexaFinanças início">
          <span className="brand-mark small" aria-hidden="true">n</span>
          <span>Nexa<span>Finanças</span></span>
        </a>
        <div className="sidebar-section-label">ESPAÇO FINANCEIRO</div>
        <div className="nav-item active"><span className="nav-icon">◫</span> Visão geral</div>
        <div className="sidebar-bottom">
          <div className="connected-badge"><span /> Planilha conectada</div>
          <button className="signout-button" onClick={onSignOut}>Sair da conta</button>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div className="breadcrumbs">Seu espaço <span>/</span> Visão geral</div>
          <div className="sync-controls">
            <span className="sync-time">
              <span className="sync-dot" />
              {lastSynced ? `Atualizado às ${lastSynced.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : 'Aguardando sincronização'}
            </span>
            <button className="refresh-button" onClick={onRefresh} disabled={loading}>
              <span className={loading ? 'refresh-icon spinning' : 'refresh-icon'} aria-hidden="true">↻</span>
              {loading ? 'Atualizando' : 'Atualizar planilha'}
            </button>
          </div>
        </header>

        <div className="content-wrap">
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

          {error && (
            <div className="alert inline-alert" role="alert">
              <span>{error}</span>
              <button onClick={onRefresh}>Tentar novamente</button>
            </div>
          )}

          <section className="metrics-grid" aria-label="Resumo financeiro">
            <MetricCard title="Livre real" value={metric(summaryLabels.freeBalance)} prominent detail="Disponível sem mexer na reserva" />
            <MetricCard title="Reserva intocável" value={metric(summaryLabels.reserve)} detail="Seu dinheiro protegido" />
            <MetricCard title="Sobra real" value={metric(summaryLabels.realSurplus)} detail="Saldo menos fatura do cartão" />
            <MetricCard title="Saldo no Santander" value={metric(summaryLabels.realBalance)} detail="Seu saldo em conta" />
            <MetricCard title="Entradas no mês" value={metric(summaryLabels.income)} detail={formatMonth(month)} />
            <MetricCard title="Saídas no mês" value={metric(summaryLabels.expenses)} detail={formatMonth(month)} />
            <MetricCard title="Saldo do mês" value={metric(summaryLabels.monthlyBalance)} detail="Entradas menos saídas" />
            <MetricCard title="Ritmo do livre por dia" value={metric(summaryLabels.dailyPace)} detail="Para acompanhar seu ritmo" />
          </section>

          <div className="dashboard-columns">
            <section className="panel wishes-panel">
              <div className="panel-heading">
                <div>
                  <p className="eyebrow">ANTES DE GASTAR</p>
                  <h2>Vontades pendentes</h2>
                </div>
                <span className="count-badge">{pendingWishes.length}</span>
              </div>
              {pendingWishes.length ? (
                <div className="wish-list">
                  {pendingWishes.slice(0, 5).map((wish, index) => (
                    <article className="wish-row" key={`${wish.description}-${wish.date}-${index}`}>
                      <div className="wish-avatar" aria-hidden="true">{wish.description.trim().charAt(0).toLocaleUpperCase('pt-BR')}</div>
                      <div className="wish-main">
                        <strong>{wish.description}</strong>
                        <span>{[wish.location, wish.category].filter(Boolean).join(' · ') || 'Sem local ou categoria'}</span>
                        {wish.verdict && <small>{wish.verdict}</small>}
                      </div>
                      <div className="wish-values">
                        <strong>{formatCurrency(wish.amount)}</strong>
                        <span>Livre depois {wish.freeAfter ? formatCurrency(parseCurrency(wish.freeAfter)) : '—'}</span>
                      </div>
                    </article>
                  ))}
                </div>
              ) : (
                <div className="empty-state"><span aria-hidden="true">✓</span><p>Nenhuma vontade pendente por aqui.</p></div>
              )}
            </section>

            <section className="panel guide-panel">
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
              <div>
                <p className="eyebrow">MOVIMENTAÇÕES RECENTES</p>
                <h2>Últimos lançamentos</h2>
              </div>
              <span className="readonly-badge">Somente leitura</span>
            </div>
            <div className="transaction-columns">
              <TransactionList title="Entradas" items={latestEntries} variant="income" />
              <TransactionList title="Saídas" items={latestExpenses} variant="expense" />
            </div>
          </section>

          <footer className="dashboard-footer">
            <span>Os valores são lidos diretamente da planilha “Finanças do Felipe”.</span>
            <span>Esta etapa é somente leitura.</span>
          </footer>
        </div>
      </main>
    </div>
  )
}

function MetricCard({ title, value, detail, prominent = false }: { title: string; value: number | null; detail: string; prominent?: boolean }) {
  return (
    <article className={prominent ? 'metric-card metric-primary' : 'metric-card'}>
      <div className="metric-label"><span className="metric-dot" />{title}</div>
      <div className="metric-value">{formatCurrency(value)}</div>
      <div className="metric-detail">{detail}</div>
    </article>
  )
}

function TransactionList({ title, items, variant }: { title: string; items: Transaction[]; variant: 'income' | 'expense' }) {
  return (
    <div className="transaction-list">
      <div className="transaction-list-title"><span className={`transaction-dot ${variant}`} />{title}</div>
      {items.length ? items.map((item, index) => (
        <div className="transaction-row" key={`${item.description}-${item.date}-${index}`}>
          <div className={`transaction-icon ${variant}`}>{variant === 'income' ? '↙' : '↗'}</div>
          <div className="transaction-info">
            <strong>{item.description}</strong>
            <span>{formatDate(item.date)}{item.category ? ` · ${item.category}` : ''}</span>
          </div>
          <strong className={variant === 'income' ? 'amount-income' : 'amount-expense'}>
            {variant === 'income' ? '+' : '−'}{formatCurrency(item.amount)}
          </strong>
        </div>
      )) : <p className="list-empty">Nenhum lançamento encontrado.</p>}
    </div>
  )
}

function getTransactions(rows: SheetRows): Transaction[] {
  return rows.slice(1)
    .filter((row) => Boolean(row[1]?.trim()))
    .map((row) => ({
      date: row[0] ?? '',
      description: row[1].trim(),
      category: row[2] ?? '',
      amount: parseCurrency(row[3]),
    }))
    .sort((left, right) => (dateTimestamp(right.date) - dateTimestamp(left.date)))
}

function getPendingWishes(rows: SheetRows): Wish[] {
  return rows.slice(1)
    .filter((row) => Boolean(row[1]?.trim()) && Boolean(row[2]?.trim()) && row[5]?.trim().toLocaleLowerCase('pt-BR') === 'pendente')
    .map((row) => ({
      date: row[0] ?? '',
      description: row[1].trim(),
      amount: parseCurrency(row[2]),
      location: row[3] ?? '',
      category: row[4] ?? '',
      freeAfter: row[6] ?? '',
      verdict: row[7] ?? '',
    }))
    .sort((left, right) => dateTimestamp(right.date) - dateTimestamp(left.date))
}

function dateTimestamp(value: string): number {
  const date = new Date(value.split('/').length === 3 ? value.split('/').reverse().join('-') : value)
  return Number.isNaN(date.getTime()) ? 0 : date.getTime()
}

function LoadingScreen() {
  return (
    <main className="loading-page" role="status">
      <div className="brand-mark" aria-hidden="true">n</div>
      <div className="loading-spinner" />
      <h1>Buscando seu panorama</h1>
      <p>Estamos lendo sua planilha com segurança.</p>
    </main>
  )
}

function GoogleGlyph() {
  return <svg aria-hidden="true" viewBox="0 0 48 48" className="google-glyph"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5Z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94a11.06 11.06 0 0 1-4.8 7.26l7.73 6C44.38 38.08 47 31.89 47 24.55Z"/><path fill="#FBBC05" d="M10.53 28.59a14.39 14.39 0 0 1 0-9.18l-7.98-6.2a23.92 23.92 0 0 0 0 21.58l7.98-6.2Z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.9-5.8l-7.73-6c-2.14 1.44-4.89 2.3-8.17 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48Z"/></svg>
}
