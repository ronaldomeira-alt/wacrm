import { afterEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from './encryption';
import { sendQualifiedLeadEvent } from './meta-capi';

const ACCOUNT_ID = 'account-1';
const CONVERSATION_ID = 'conversation-1';
const TOKEN = 'fake-system-user-token';
const DATASET_ID = '1121286078371356';
const WABA_ID = '1849275579374951';
const CLID = 'AbCdEf123';

interface FakeDbOptions {
  duplicate?: boolean;
  writeFailure?: boolean;
  ctwaReferral?: { ctwa_clid?: string } | null;
  whatsappConfig?: {
    access_token: string | null;
    waba_id: string | null;
    meta_capi_dataset_id: string | null;
  } | null;
}

function fakeDb(opts: FakeDbOptions) {
  return {
    rpc(name: string, args: Record<string, unknown>) {
      if (name === 'claim_qualified_lead')
        return Promise.resolve({
          data: {
            lease: 'test',
            attempts: 1,
            occurred_at: '2026-12-16T01:00:00Z',
          },
        });
      if (name === 'finish_qualified_lead')
        return Promise.resolve(
          opts.writeFailure
            ? { error: {} }
            : {
                data: {
                  state: args.p_state,
                  accepted_at: '2026-12-16T01:00:02Z',
                },
              }
        );
      throw Error(name);
    },
    from(table: string) {
      if (table === 'conversations') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: () =>
                  Promise.resolve({
                    data:
                      opts.ctwaReferral !== undefined
                        ? {
                            ctwa_referral: opts.ctwaReferral,
                            meta_capi_qualified_at: opts.duplicate
                              ? '2026-12-16T01:00:02Z'
                              : null,
                          }
                        : null,
                    error: null,
                  }),
              }),
            }),
          }),
          update: () => ({
            eq: () => ({
              eq: () => Promise.resolve({ error: null }),
            }),
          }),
        };
      }
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: opts.whatsappConfig ?? null,
                  error: null,
                }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table in test: ${table}`);
    },
  };
}

describe('sendQualifiedLeadEvent', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('returns no_ctwa_clid when the conversation has no CTWA referral', async () => {
    const db = fakeDb({ ctwaReferral: null });
    const result = await sendQualifiedLeadEvent(
      db as never,
      ACCOUNT_ID,
      CONVERSATION_ID
    );
    expect(result).toEqual({ sent: false, reason: 'no_ctwa_clid' });
  });

  it('returns capi_not_configured when the account has no dataset set up', async () => {
    const db = fakeDb({
      ctwaReferral: { ctwa_clid: CLID },
      whatsappConfig: {
        access_token: encrypt(TOKEN),
        waba_id: WABA_ID,
        meta_capi_dataset_id: null,
      },
    });
    const result = await sendQualifiedLeadEvent(
      db as never,
      ACCOUNT_ID,
      CONVERSATION_ID
    );
    expect(result).toEqual({ sent: false, reason: 'capi_not_configured' });
  });

  it('posts the QualifiedLead event to the right dataset with the decrypted token and ctwa_clid', async () => {
    const db = fakeDb({
      ctwaReferral: { ctwa_clid: CLID },
      whatsappConfig: {
        access_token: encrypt(TOKEN),
        waba_id: WABA_ID,
        meta_capi_dataset_id: DATASET_ID,
      },
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ events_received: 1 }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await sendQualifiedLeadEvent(
      db as never,
      ACCOUNT_ID,
      CONVERSATION_ID
    );

    expect(result).toEqual({ sent: true, qualifiedAt: '2026-12-16T01:00:02Z' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://graph.facebook.com/v21.0/${DATASET_ID}/events`);
    expect(init.headers.Authorization).toBe('Bearer ' + TOKEN);
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body);
    expect(body.data[0]).toMatchObject({
      event_name: 'QualifiedLead',
      event_id: `qualified-lead:${CONVERSATION_ID}`,
      action_source: 'business_messaging',
      messaging_channel: 'whatsapp',
      user_data: { whatsapp_business_account_id: WABA_ID, ctwa_clid: CLID },
    });
    expect(typeof body.data[0].event_time).toBe('number');
    expect(body.test_event_code).toBeUndefined();
  });

  it('uses a deterministic event_id derived only from the conversation, stable across calls', async () => {
    const db = fakeDb({
      ctwaReferral: { ctwa_clid: CLID },
      whatsappConfig: {
        access_token: encrypt(TOKEN),
        waba_id: WABA_ID,
        meta_capi_dataset_id: DATASET_ID,
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ events_received: 1 }),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    await sendQualifiedLeadEvent(db as never, ACCOUNT_ID, CONVERSATION_ID);
    await sendQualifiedLeadEvent(db as never, ACCOUNT_ID, CONVERSATION_ID);

    const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    const secondBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    // Same logical event on retry/reprocessing → same event_id, never a
    // fresh random one — this is what lets Meta's own dedup collapse it.
    expect(firstBody.data[0].event_id).toBe(secondBody.data[0].event_id);
  });

  it('includes test_event_code only when explicitly passed by the caller (test harness), never by default', async () => {
    const db = fakeDb({
      ctwaReferral: { ctwa_clid: CLID },
      whatsappConfig: {
        access_token: encrypt(TOKEN),
        waba_id: WABA_ID,
        meta_capi_dataset_id: DATASET_ID,
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ events_received: 1 }),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    await sendQualifiedLeadEvent(db as never, ACCOUNT_ID, CONVERSATION_ID, {
      testEventCode: 'TEST12345',
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.test_event_code).toBe('TEST12345');
    // The per-event fields are unaffected — test_event_code rides alongside,
    // not instead of, the real payload.
    expect(body.data[0].event_name).toBe('QualifiedLead');
  });

  it('returns graph_api_error when Meta rejects the event', async () => {
    const db = fakeDb({
      ctwaReferral: { ctwa_clid: CLID },
      whatsappConfig: {
        access_token: encrypt(TOKEN),
        waba_id: WABA_ID,
        meta_capi_dataset_id: DATASET_ID,
      },
    });
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: 'Invalid OAuth access token' } }),
    }) as unknown as typeof fetch;

    const result = await sendQualifiedLeadEvent(
      db as never,
      ACCOUNT_ID,
      CONVERSATION_ID
    );
    expect(result).toEqual({
      sent: false,
      reason: 'graph_api_error',
      detail: 'A Meta não confirmou o recebimento (HTTP 400).',
    });
  });

  const valid = {
    ctwaReferral: { ctwa_clid: CLID },
    whatsappConfig: {
      access_token: encrypt(TOKEN),
      waba_id: WABA_ID,
      meta_capi_dataset_id: DATASET_ID,
    },
  };
  it.each([0, 2, undefined])('fails closed for receipt %s', async (count) => {
    global.fetch = vi
      .fn()
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ events_received: count }),
      });
    const result = await sendQualifiedLeadEvent(
      fakeDb(valid) as never,
      ACCOUNT_ID,
      CONVERSATION_ID
    );
    expect(result.sent).toBe(false);
  });
  it('suppresses a duplicate before HTTP', async () => {
    global.fetch = vi.fn();
    expect(
      await sendQualifiedLeadEvent(
        fakeDb({ ...valid, duplicate: true }) as never,
        ACCOUNT_ID,
        CONVERSATION_ID
      )
    ).toMatchObject({ duplicate: true });
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('does not report success on a lost database acknowledgement', async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ events_received: 1 }),
      });
    expect(
      await sendQualifiedLeadEvent(
        fakeDb({ ...valid, writeFailure: true }) as never,
        ACCOUNT_ID,
        CONVERSATION_ID
      )
    ).toMatchObject({ reason: 'persistence_error' });
  });
  it('preserves event time and key on retry after explicit rejection, holds ambiguous timeouts', async () => {
    const db = fakeDb(valid);
    const rpc = vi.spyOn(db, 'rpc');
    const f = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        json: async () => ({ error: { is_transient: true } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ events_received: 1 }),
      })
      .mockRejectedValueOnce(Error('timeout'));
    global.fetch = f;
    for (let i = 0; i < 3; i++)
      await sendQualifiedLeadEvent(db as never, ACCOUNT_ID, CONVERSATION_ID);
    expect(f.mock.calls[0][1].body).toEqual(f.mock.calls[1][1].body);
    expect(
      rpc.mock.calls
        .filter((c) => c[0] === 'finish_qualified_lead')
        .map((c) => c[1].p_state)
    ).toEqual(['pending', 'accepted', 'uncertain']);
  });
});
