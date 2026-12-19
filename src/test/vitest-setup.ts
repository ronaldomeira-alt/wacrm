import { vi } from 'vitest';

// Default unit-test mock for livvy_restricted_offers so existing suites that
// do not exercise offer-guard do not fail closed due to missing Supabase env.
// Suites testing offer-guard / admin-client override this with their own vi.mock.
vi.mock('@/lib/push/admin-client', () => ({
  supabaseAdmin: () => ({
    rpc: async (method: string) =>
      method === 'livvy_restricted_offers'
        ? { data: [], error: null }
        : { data: null, error: { message: `unmocked rpc: ${method}` } },
  }),
}));
