/**
 * [goal 144] For a test of what a route ANSWERS, not of its per-client limit: every limit of src/lib/route-limits.ts lets
 * the request through, as it does for one client under its limit (an allowed request is answered exactly as before the
 * limits existed). The limits themselves are tested in src/app/api/route-limits.routes.test.ts and
 * route-limits.budget.test.ts, through the real limiter.
 *
 *   vi.mock('@/lib/route-limits', async (importOriginal) =>
 *     (await import('@/test-utils/route-limits-off')).routeLimitsOff(await importOriginal()))
 */
export function routeLimitsOff<T extends object>(actual: T): T {
  return {
    ...actual,
    limitClient: async () => null,
    limitClientAndWallet: async () => null,
    limitAdminClient: async () => null,
    refuseFailedSecret: async () => null,
    // The /api/v1 failed-lookup gate: the key lookup itself, as it ran before the gate existed.
    verifyApiKeyLimited: async (req: import('next/server').NextRequest) => (await import('@/lib/api-auth')).verifyApiKey(req),
  }
}
