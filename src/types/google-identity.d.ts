interface GoogleTokenResponse {
  access_token?: string
  expires_in?: string
  error?: string
  error_description?: string
}

interface GoogleTokenClient {
  callback: (response: GoogleTokenResponse) => void
  error_callback?: (error: { type: string; message?: string }) => void
  requestAccessToken: (options?: { prompt?: string }) => void
}

interface Window {
  google?: {
    accounts?: {
      oauth2?: {
        initTokenClient: (options: {
          client_id: string
          scope: string
          callback: (response: GoogleTokenResponse) => void
          error_callback: (error: { type: string; message?: string }) => void
        }) => GoogleTokenClient
      }
    }
  }
}
