import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const RONALDO_ID = '9e4fc8ba-cee9-440b-b3b4-e74b52135293';
const THATIANNA_ID = '8d09922c-dbb5-4ea9-9c23-9b72dd8ce7a8';

const metaMocks = vi.hoisted(() => ({
  sendMediaMessage: vi.fn(async () => ({ messages: [{ id: 'wamid.media.1' }] })),
  sendTextMessage: vi.fn(async () => ({ messages: [{ id: 'wamid.text.1' }] })),
  sendTemplateMessage: vi.fn(async () => ({ messages: [{ id: 'wamid.tpl.1' }] })),
  sendInteractiveButtons: vi.fn(async () => ({ messages: [{ id: 'wamid.btn.1' }] })),
  sendInteractiveList: vi.fn(async () => ({ messages: [{ id: 'wamid.list.1' }] })),
}));

vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendMediaMessage: metaMocks.sendMediaMessage,
  sendTextMessage: metaMocks.sendTextMessage,
  sendTemplateMessage: metaMocks.sendTemplateMessage,
  sendInteractiveButtons: metaMocks.sendInteractiveButtons,
  sendInteractiveList: metaMocks.sendInteractiveList,
  MetaApiError: class extends Error {
    httpStatus = 500;
    code = 0;
  },
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn((token: string) => token),
  encrypt: vi.fn((token: string) => token),
  isLegacyFormat: vi.fn(() => false),
}));
vi.mock('@/lib/automations/engine', () => ({ runAutomationsForTrigger: vi.fn(async () => {}) }));
vi.mock('@/lib/whatsapp/ctwa-fep', () => ({ maybeActivateCtwaFep: vi.fn(async () => {}) }));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: vi.fn(() => ({
    from: () => ({
      update: () => ({
        eq: () => ({
          eq: () => ({
            eq: async () => ({ error: null }),
          }),
        }),
      }),
    }),
  })),
}));
vi.mock('@/lib/documents/generate-document-preview', () => ({
  generateDocumentPreviewFromUrl: vi.fn(async () => {}),
  looksLikePdf: () => false,
}));
vi.mock('@/lib/storage/resolve-media-for-send', () => ({
  resolveMediaUrlForSend: vi.fn(async (u: string) => u),
}));
vi.mock('@/lib/ai/transcribe-audio', () => ({
  transcribeAgentAudioMessage: vi.fn(async () => {}),
}));
vi.mock('@/lib/whatsapp/session-window', () => ({
  getConversationSessionStatus: vi.fn(async () => ({ windowOpen: true })),
  validateApprovedTemplateSubmission: vi.fn(() => ({ valid: true })),
}));

import { sendMessageToConversation } from './send-message';

interface DbCapture {
  insertedMessages: Record<string, unknown>[];
  conversationUpdates: Array<{ payload: Record<string, unknown>; guardedNull: boolean }>;
}

function makeMockDb(initialAssignedAgentId: string | null): { db: SupabaseClient; capture: DbCapture } {
  const capture: DbCapture = {
    insertedMessages: [],
    conversationUpdates: [],
  };

  const conversationData = {
    id: 'conv-1',
    account_id: 'acct-1',
    assigned_agent_id: initialAssignedAgentId,
    ai_transfer_status: 'none',
    last_customer_message_at: new Date().toISOString(),
    contact: { id: 'c-1', phone: '5583999999999' },
  };

  const db = {
    from(table: string) {
      if (table === 'conversations') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                single: async () => ({ data: conversationData, error: null }),
              }),
            }),
          }),
          update: (payload: Record<string, unknown>) => ({
            eq: () => {
              const entry = { payload, guardedNull: false };
              capture.conversationUpdates.push(entry);
              const thenable = {
                is: async () => {
                  entry.guardedNull = true;
                  return { error: null };
                },
                then: (resolve: (v: { error: null }) => void) => resolve({ error: null }),
              };
              return thenable;
            },
          }),
        };
      }
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  phone_number_id: 'pn-1',
                  access_token: 'tok-1',
                  status: 'connected',
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'messages') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                limit: async () => ({ data: [], error: null }),
              }),
            }),
          }),
          insert: (row: Record<string, unknown>) => {
            capture.insertedMessages.push(row);
            return {
              select: () => ({
                single: async () => ({
                  data: { id: 'msg-1', ...row },
                  error: null,
                }),
              }),
            };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  } as unknown as SupabaseClient;

  return { db, capture };
}

describe('sendMessageToConversation — human responder attribution across all modalities', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const cases = [
    { label: 'Ronaldo por texto', senderId: RONALDO_ID, messageType: 'text', contentText: 'Olá!' },
    { label: 'Ronaldo por áudio', senderId: RONALDO_ID, messageType: 'audio', mediaUrl: 'https://r2.test/audio.ogg' },
    { label: 'Thatianna por texto', senderId: THATIANNA_ID, messageType: 'text', contentText: 'Oi!' },
    { label: 'Thatianna por áudio', senderId: THATIANNA_ID, messageType: 'audio', mediaUrl: 'https://r2.test/audio2.ogg' },
    { label: 'Ronaldo por imagem', senderId: RONALDO_ID, messageType: 'image', mediaUrl: 'https://r2.test/img.jpg' },
    { label: 'Thatianna por documento', senderId: THATIANNA_ID, messageType: 'document', mediaUrl: 'https://r2.test/doc.pdf', filename: 'ficha.pdf' },
  ];

  for (const tc of cases) {
    it(`persists sender_id and assigns unassigned conversation for ${tc.label}`, async () => {
      const { db, capture } = makeMockDb(null);

      await sendMessageToConversation(db, 'acct-1', {
        conversationId: 'conv-1',
        messageType: tc.messageType,
        contentText: tc.contentText ?? null,
        mediaUrl: tc.mediaUrl ?? null,
        filename: tc.filename ?? null,
        senderId: tc.senderId,
      });

      expect(capture.insertedMessages).toHaveLength(1);
      expect(capture.insertedMessages[0].sender_type).toBe('agent');
      expect(capture.insertedMessages[0].sender_id).toBe(tc.senderId);

      const assignUpdate = capture.conversationUpdates.find(
        (u) => 'assigned_agent_id' in u.payload
      );
      expect(assignUpdate).toBeDefined();
      expect(assignUpdate?.payload.assigned_agent_id).toBe(tc.senderId);
      expect(assignUpdate?.guardedNull).toBe(true);
    });
  }

  it('preserves first-responder ownership when another operator replies later (alternância)', async () => {
    const { db, capture } = makeMockDb(RONALDO_ID);

    await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'conv-1',
      messageType: 'text',
      contentText: 'Complementando o atendimento',
      senderId: THATIANNA_ID,
    });

    expect(capture.insertedMessages[0].sender_id).toBe(THATIANNA_ID);
    const assignUpdate = capture.conversationUpdates.find(
      (u) => 'assigned_agent_id' in u.payload
    );
    expect(assignUpdate).toBeUndefined();
  });
});
