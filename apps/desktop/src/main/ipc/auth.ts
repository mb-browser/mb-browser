import type { AppSettings } from '@mb-browser/core'
import { isStoredSessionActive, loginWithPassword } from '@mb-browser/core'

export interface AuthSession {
  loggedIn: boolean
  apiBaseUrl: string
  username?: string
  expiresAt?: number
}

export function isSessionActive(settings: AppSettings): boolean {
  return isStoredSessionActive(settings)
}

export function buildAuthSession(settings: AppSettings): AuthSession {
  return {
    loggedIn: isSessionActive(settings),
    apiBaseUrl: settings.apiBaseUrl,
    username: settings.username,
    expiresAt: settings.accessTokenExpiresAt,
  }
}

export async function loginWithClientAudience(
  apiBaseUrl: string,
  username: string,
  password: string,
  machineId: string,
) {
  return loginWithPassword(apiBaseUrl, username, password, 'client', {
    clientType: 'desktop',
    machineId,
  })
}
