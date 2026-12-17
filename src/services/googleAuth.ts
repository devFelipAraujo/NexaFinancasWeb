import { GOOGLE_CLIENT_ID, GOOGLE_SHEETS_SCOPE } from '../config'

export class AuthenticationRequiredError extends Error {
  constructor(message = 'Sua sessão do Google expirou. Entre novamente para continuar.') {
    super(message)
    this.name = 'AuthenticationRequiredError'
  }
}

let tokenClient: GoogleTokenClient | undefined
let currentToken: string | undefined
let expiresAt = 0
let refreshPromise: Promise<string> | undefined
let pendingRequest:
  | {
      resolve: (token: string) => void
      reject: (error: Error) => void
    }
  | undefined

export async function signInWithGoogle(): Promise<string> {
  return requestToken('select_account')
}

export async function getAccessToken(): Promise<string> {
  if (currentToken && Date.now() < expiresAt - 60_000) return currentToken
  if (!currentToken) throw new AuthenticationRequiredError()
  return refreshAccessToken()
}

export async function refreshAccessToken(): Promise<string> {
  if (!currentToken) throw new AuthenticationRequiredError()
  if (!refreshPromise) {
    refreshPromise = requestToken('')
      .catch(() => {
        clearGoogleToken()
        throw new AuthenticationRequiredError()
      })
      .finally(() => {
        refreshPromise = undefined
      })
  }
  return refreshPromise
}

export function clearGoogleToken(): void {
  currentToken = undefined
  expiresAt = 0
}

function requestToken(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    void waitForGoogleIdentity()
      .then(() => {
        if (!tokenClient) {
          const oauth = window.google?.accounts?.oauth2
          if (!oauth) throw new Error('O login do Google não ficou disponível. Verifique sua conexão e tente novamente.')
          tokenClient = oauth.initTokenClient({
            client_id: GOOGLE_CLIENT_ID,
            scope: GOOGLE_SHEETS_SCOPE,
            callback: handleTokenResponse,
            error_callback: (error) => {
              const message = error.message || 'Não foi possível concluir o login com o Google.'
              pendingRequest?.reject(new Error(message))
              pendingRequest = undefined
            },
          })
        }

        pendingRequest = { resolve, reject }
        tokenClient.requestAccessToken({ prompt })
      })
      .catch(reject)
  })
}

function handleTokenResponse(response: GoogleTokenResponse): void {
  const pending = pendingRequest
  pendingRequest = undefined
  if (!pending) return

  if (response.error || !response.access_token) {
    pending.reject(
      new Error(response.error_description || 'O Google não autorizou o acesso à planilha.'),
    )
    return
  }

  currentToken = response.access_token
  expiresAt = Date.now() + Number(response.expires_in || 3600) * 1000
  pending.resolve(currentToken)
}

async function waitForGoogleIdentity(): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!window.google?.accounts?.oauth2 && Date.now() < deadline) {
    await new Promise((resolve) => window.setTimeout(resolve, 100))
  }
  if (!window.google?.accounts?.oauth2) {
    throw new Error('Não foi possível carregar o login do Google. Verifique sua conexão e tente novamente.')
  }
}
