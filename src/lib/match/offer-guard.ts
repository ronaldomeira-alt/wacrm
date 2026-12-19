import { supabaseAdmin } from '@/lib/push/admin-client';

const words = (s: string) =>
  ' ' + s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim() + ' ';

export function restrictedContent(rows: unknown, content: unknown): boolean {
  if (!Array.isArray(rows)) return true;
  const raw = JSON.stringify(content ?? '').toLowerCase();
  const text = words(raw);
  return rows.some(item => {
    if (!item || !item.id || !item.pid || !Array.isArray(item.names)) return true;
    if (raw.includes(item.id.toLowerCase()) || raw.includes(item.pid.toLowerCase())) return true;
    return item.names.some((name: string) => {
      const n = words(name);
      return n.trim().length >= 4 && text.includes(n);
    });
  });
}

// A verificação antecede qualquer envio comercial, inclusive mensagens
// preparadas antes da alteração da ficha. Nunca guardar o resultado em cache.
export async function containsInformative(accountId: string, content: unknown): Promise<boolean> {
  if (!accountId) return true;
  try {
    const {data,error} = await supabaseAdmin().rpc('livvy_restricted_offers',{p_account:accountId});
    return !!error || restrictedContent(data,content);
  } catch {
    return true;
  }
}
