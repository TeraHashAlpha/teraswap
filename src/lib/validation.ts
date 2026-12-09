/**
 * Shared validation utilities for API routes and client-side code.
 * Centralizes address/amount/txHash validation to avoid inconsistencies.
 */

import { secretMatches } from './auth'

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/
const TX_HASH_RE = /^0x[a-fA-F0-9]{64}$/

/** Check if a string is a valid Ethereum address (0x + 40 hex chars) */
export function isValidAddress(addr: unknown): addr is string {
  return typeof addr === 'string' && ADDRESS_RE.test(addr)
}

/** Check if a string is a valid transaction hash (0x + 64 hex chars) */
export function isValidTxHash(hash: unknown): hash is string {
  return typeof hash === 'string' && TX_HASH_RE.test(hash)
}

/** Check if a value is a positive numeric string (for token amounts) */
export function isValidAmount(amount: unknown): amount is string {
  if (typeof amount !== 'string') return false
  const num = Number(amount)
  return !isNaN(num) && num > 0 && isFinite(num)
}

/** Validate and cap a string to a max length (for DB fields) */
export function cap(val: unknown, max = 500): string {
  if (typeof val !== 'string') return ''
  return val.slice(0, max)
}

/** Validate origin header against allowed domains */
export function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false
  return (
    origin === 'https://teraswap.app' ||
    origin === 'https://www.teraswap.app' ||
    origin.startsWith('http://localhost:') ||
    origin.startsWith('http://127.0.0.1:')
  )
}

/**
 * API-CRITICAL-01: Timing-safe string comparison for secrets: `a` is the token a request sent, `b` the configured
 * secret. Prevents timing side-channel attacks on bearer tokens.
 * [goal 143 §4 / A110 P-6] A weak secret `b` (under 32 characters, or "undefined"/"null": isWeakSecret in auth.ts)
 * counts as unset: false, whatever `a` is.
 * [goal 143 §5 / A85 SEC-16] No length short-circuit any more (it told a caller the secret's length): the one
 * comparison, secretMatches in auth.ts, writes both sides at one fixed width first. No route calls this now; they use
 * verifyBearerToken.
 */
export function safeCompare(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  return secretMatches(a, b)
}
