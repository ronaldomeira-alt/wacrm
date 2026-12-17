'use client';

import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import { Loader2, CheckCircle2 } from 'lucide-react';
import { format } from 'date-fns';
import { ptBR } from 'date-fns/locale';

interface MetaCapiQualifyButtonProps {
  conversationId?: string | null;
  contactId?: string | null;
  initialQualifiedAt?: string | null;
  hasCtwaClid?: boolean;
  onQualified?: (qualifiedAt: string) => void;
  className?: string;
}

function MetaInfinityIcon({ className = 'size-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M18.178 8c5.096 0 5.096 8 0 8-5.095 0-7.267-8-12.356-8-5.096 0-5.096 8 0 8 5.09 0 7.261-8 12.356-8Z" />
    </svg>
  );
}

export function MetaCapiQualifyButton(props: MetaCapiQualifyButtonProps) {
  const key = [
    props.conversationId,
    props.contactId,
    props.initialQualifiedAt,
    props.hasCtwaClid,
  ].join('/');
  return <QualificationControl key={key} {...props} />;
}

function QualificationControl({
  conversationId,
  contactId,
  initialQualifiedAt,
  hasCtwaClid,
  onQualified,
  className = '',
}: MetaCapiQualifyButtonProps) {
  const [qualifiedAt, setQualifiedAt] = useState<string | null>(
    initialQualifiedAt ?? null
  );
  const [loading, setLoading] = useState(false);
  const [knownHasClid, setKnownHasClid] = useState<boolean | undefined>(
    hasCtwaClid
  );

  useEffect(() => {
    let active = true;

    if (
      (initialQualifiedAt === undefined || hasCtwaClid === undefined) &&
      (conversationId || contactId)
    ) {
      const param = conversationId
        ? 'conversationId=' + conversationId
        : 'contactId=' + contactId;
      fetch('/api/meta-capi/qualify-lead?' + param)
        .then((r) => r.json())
        .then((data) => {
          if (active && data && !data.error) {
            setQualifiedAt(data.qualified_at ?? null);
            setKnownHasClid(data.has_ctwa_clid);
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [conversationId, contactId, initialQualifiedAt, hasCtwaClid]);

  async function handleQualify() {
    if (!conversationId && !contactId) return;

    setLoading(true);
    try {
      const res = await fetch('/api/meta-capi/qualify-lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId, contactId }),
      });

      const data = await res.json();

      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Falha ao qualificar lead na Meta');
      }

      const now = data.qualified_at;
      if (!now) throw new Error('Sem confirmação persistida.');
      setQualifiedAt(now);
      setKnownHasClid(true);
      toast.success(
        data.duplicate
          ? 'Qualificação já registrada.'
          : 'A API da Meta confirmou o recebimento.'
      );
      if (onQualified) onQualified(now);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Erro ao qualificar lead';
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }

  const formattedDate = qualifiedAt
    ? format(new Date(qualifiedAt), "dd/MM 'às' HH:mm", { locale: ptBR })
    : null;

  return (
    <div className={`inline-flex items-center ${className}`}>
      {qualifiedAt ? (
        <div className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-400">
          <CheckCircle2 className="size-3.5 shrink-0" />
          <span
            title={formattedDate ?? undefined}
            className="text-[11px] leading-tight font-semibold"
          >
            Envio registrado
          </span>
        </div>
      ) : (
        <Button
          type="button"
          onClick={handleQualify}
          disabled={loading || knownHasClid === false}
          title={
            knownHasClid === false
              ? 'Esta conversa não tem identificador de clique CTWA.'
              : undefined
          }
          size="sm"
          className="inline-flex items-center justify-center gap-1.5 rounded-md bg-[#0081FB] px-2.5 text-xs font-semibold text-white shadow-xs transition-all hover:bg-[#0074e4]"
        >
          {loading ? (
            <>
              <Loader2 className="size-3.5 animate-spin" />
              <span>Qualificando...</span>
            </>
          ) : (
            <>
              <MetaInfinityIcon className="size-3.5 shrink-0" />
              <span>
                {knownHasClid === false
                  ? 'Sem clique CTWA'
                  : 'Qualificar Lead na Meta'}
              </span>
            </>
          )}
        </Button>
      )}
    </div>
  );
}
