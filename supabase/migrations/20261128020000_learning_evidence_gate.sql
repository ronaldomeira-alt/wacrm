-- DEM-008 — evidência verificada e auditoria do gate de aprovação por empreendimento
-- Aditiva e idempotente. Nenhuma tabela/coluna existente é alterada de forma destrutiva.

begin;

-- 1) Prova por mensagem (sem texto de cliente; apenas ids e suporte).
create table if not exists public.learning_evidence (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  suggestion_id uuid not null references public.ai_suggestions(id) on delete cascade,
  property_id uuid not null references public.properties(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  agent_id uuid not null,
  support text not null check (support in ('supports', 'contradicts')),
  fact_hash text not null,
  verified_at timestamptz not null default now(),
  unique (suggestion_id, message_id)
);

create index if not exists idx_learning_evidence_account
  on public.learning_evidence (account_id);
create index if not exists idx_learning_evidence_suggestion
  on public.learning_evidence (suggestion_id);
create index if not exists idx_learning_evidence_property
  on public.learning_evidence (account_id, property_id);

alter table public.learning_evidence enable row level security;

drop policy if exists learning_evidence_select on public.learning_evidence;
create policy learning_evidence_select on public.learning_evidence
  for select using (is_account_member(account_id));
-- Escrita só por service_role (cron). Sem policy de insert/update/delete.

-- 2) Auditoria de decisão (idempotente por sugestão e decisão).
create table if not exists public.learning_approval_audit (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  -- Sem FK: o cleanup de sugestões ignoradas apaga a linha e o id precisa sobreviver na auditoria.
  suggestion_id uuid,
  property_id uuid references public.properties(id) on delete set null,
  knowledge_type text not null,
  mode text not null default 'on' check (mode in ('on', 'shadow', 'off')),
  decision text not null check (decision in ('auto_approved', 'kept_pending')),
  reason text not null,
  distinct_conversations integer not null default 0,
  evidence_count integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists uq_learning_audit_auto
  on public.learning_approval_audit (suggestion_id, mode)
  where decision = 'auto_approved' and suggestion_id is not null;

create unique index if not exists uq_learning_audit_pending
  on public.learning_approval_audit (suggestion_id, mode)
  where decision = 'kept_pending' and suggestion_id is not null;

create index if not exists idx_learning_approval_audit_account_created
  on public.learning_approval_audit (account_id, created_at desc);

alter table public.learning_approval_audit enable row level security;

drop policy if exists learning_approval_audit_select on public.learning_approval_audit;
create policy learning_approval_audit_select on public.learning_approval_audit
  for select using (is_account_member(account_id));
-- Escrita só por service_role (cron).

-- 3) Cursor de revalidação da fila legada (fora do payload, que a PATCH sobrescreve).
alter table public.ai_suggestions
  add column if not exists last_learning_revalidated_at timestamptz;

create index if not exists idx_ai_suggestions_learning_revalidation
  on public.ai_suggestions (account_id, last_learning_revalidated_at, created_at)
  where category = 'learning' and status = 'pending';

comment on table public.learning_evidence is
  'DEM-008: prova por mensagem original (ids apenas) do gate de conhecimento de empreendimento.';
comment on table public.learning_approval_audit is
  'DEM-008: decisão do gate por sugestão; reason é código curto, nunca texto de cliente.';

commit;
