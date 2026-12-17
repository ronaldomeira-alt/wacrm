-- Additive. No backfill. Old callers keep their existing slot function.
begin;
set local lock_timeout='3s';
alter table public.lead_intelligence add column analysis_due_at timestamptz;
create index lead_analysis_due on public.lead_intelligence(analysis_due_at) where analysis_due_at is not null;

-- Move each already-budgeted analysis to the end of its burst. Extra
-- inferences on single-message chats are opt-in, never a backfill.
create function public.claim_lead_analysis_v2(p_account_id uuid,p_contact_id uuid,p_cooldown_seconds integer,p_recovery boolean,p_single boolean)
returns boolean language plpgsql security invoker set search_path=public as $$
declare l public.lead_intelligence; t timestamptz:=now(); delay interval:=make_interval(secs=>p_cooldown_seconds);
begin
 if not p_recovery then
   insert into lead_intelligence(account_id,contact_id,analysis_due_at)
    values(p_account_id,p_contact_id,case when p_single then t+delay end)
    on conflict(contact_id) do nothing;
   if found then return false; end if;
 end if;
 select * into strict l from lead_intelligence where account_id=p_account_id and contact_id=p_contact_id for update;
 if p_recovery and (l.analysis_due_at is null or l.analysis_due_at>t) then return false; end if;
 -- An inbound can consume an overdue reservation if the worker was offline.
 if l.analysis_due_at < t-interval '24 hours' then
   update lead_intelligence set analysis_due_at=case when not p_recovery then t+delay end where id=l.id;
   return false;
 end if;
 if l.analysis_due_at is not null and l.analysis_due_at<=t then
   update lead_intelligence set analyzing_since=t, analysis_due_at=null where id=l.id;
   return true;
 end if;
 if l.analysis_due_at is null then
   update lead_intelligence set analysis_due_at=t+delay where id=l.id;
 end if;
 return false;
end $$;

-- One logical event per conversation. No message body, user data or token.
create table public.qualified_lead_delivery (
 conversation_id uuid primary key references public.conversations(id) on delete cascade,
 account_id uuid not null,
 origin text not null check(origin in ('manual','score')),
 occurred_at timestamptz not null default now(),
 state text not null default 'pending' check(state in
  ('pending','sending','accepted','rejected','uncertain','expired','unconfigured')),
 attempts integer not null default 0,
 due_at timestamptz default now(),
 lease uuid,
 detail text,
 accepted_at timestamptz,
 dataset_id text,
 trace_id text,
 duplicates integer not null default 0
);
alter table public.qualified_lead_delivery enable row level security;
revoke all on public.qualified_lead_delivery from public,anon,authenticated;
grant select,insert,update on public.qualified_lead_delivery to service_role;
create index qualified_lead_due on public.qualified_lead_delivery(due_at) where due_at is not null;

-- Capture the crossing in the same transaction as the score, before HTTP.
create function public.save_lead_score_v2(p_account uuid,p_contact uuid,p_conversation uuid,p_score integer,p_reason text,p_threshold integer,p_test boolean)
returns boolean language plpgsql security invoker set search_path=public as $$
declare old_score integer; c public.conversations;
begin
 select ai_score into strict old_score from contacts where id=p_contact and account_id=p_account for update;
 select * into strict c from conversations where id=p_conversation and account_id=p_account and contact_id=p_contact;
 update contacts set ai_score=p_score,ai_score_reason=p_reason,ai_score_updated_at=now() where id=p_contact;
 if not p_test and coalesce(old_score,0)<p_threshold and p_score>=p_threshold
   and c.meta_capi_qualified_at is null and nullif(trim(c.ctwa_referral->>'ctwa_clid'),'') is not null then
   insert into qualified_lead_delivery(conversation_id,account_id,origin) values(c.id,p_account,'score')
     on conflict(conversation_id) do nothing;
 end if;
 return true;
end $$;

-- Block duplicate clicks and competing workers even across Node restarts.
create function public.claim_qualified_lead(p_account uuid,p_conversation uuid,p_manual boolean,p_dataset text)
returns jsonb language plpgsql security invoker set search_path=public as $$
declare j qualified_lead_delivery; c conversations;
begin
 select * into strict c from conversations where id=p_conversation and account_id=p_account;
 if c.meta_capi_qualified_at is not null then
   return jsonb_build_object('already',c.meta_capi_qualified_at);
 end if;
 if nullif(trim(c.ctwa_referral->>'ctwa_clid'),'') is null then return null; end if;
 if p_manual then
    insert into qualified_lead_delivery(conversation_id,account_id,origin) values(c.id,p_account,'manual')
      on conflict(conversation_id) do nothing;
 end if;
 select * into j from qualified_lead_delivery where conversation_id=c.id and account_id=p_account for update;
 if not found then return null; end if;
 if j.state='accepted' then return jsonb_build_object('already',j.accepted_at); end if;
 if j.state='sending' and j.due_at<=now() then
   update qualified_lead_delivery set state='uncertain',detail='lease_expired',due_at=null where conversation_id=c.id;
   return null;
 end if;
 if j.occurred_at<now()-interval '24 hours' or (j.dataset_id is not null and j.dataset_id is distinct from p_dataset) then
   update qualified_lead_delivery set state='expired',due_at=null where conversation_id=c.id and state in ('pending','unconfigured','rejected');
   return null;
 end if;
 if not ((j.state='pending' and j.due_at<=now()) or (p_manual and j.state in ('rejected','unconfigured') and j.attempts<4)) then
   update qualified_lead_delivery set duplicates=duplicates+1 where conversation_id=c.id;
   return null;
 end if;
 update qualified_lead_delivery set state='sending',lease=gen_random_uuid(),attempts=attempts+1,
  due_at=now()+interval '2 minutes',dataset_id=p_dataset where conversation_id=c.id returning * into j;
 return to_jsonb(j);
end $$;

-- Commit the receipt and UI timestamp together. Never invent a success.
create function public.finish_qualified_lead(p_conversation uuid,p_lease uuid,p_state text,p_detail text,p_trace text)
returns jsonb language plpgsql security invoker set search_path=public as $$
declare j qualified_lead_delivery;
begin
 update qualified_lead_delivery set state=p_state,detail=p_detail,trace_id=p_trace,
  accepted_at=case when p_state='accepted' then now() end,
  due_at=case when p_state='pending' then now()+make_interval(mins=>case attempts when 1 then 1 when 2 then 5 else 20 end) end,
  lease=null where conversation_id=p_conversation and lease=p_lease and state='sending' returning * into strict j;
 if p_state='accepted' then
   update conversations set meta_capi_qualified_at=coalesce(meta_capi_qualified_at,j.accepted_at)
    where id=p_conversation and account_id=j.account_id;
   if not found then raise exception 'missing conversation'; end if;
 end if;
 return to_jsonb(j);
end $$;
revoke execute on function public.claim_lead_analysis_v2,public.save_lead_score_v2,public.claim_qualified_lead,public.finish_qualified_lead from public,anon,authenticated;
grant execute on function public.claim_lead_analysis_v2,public.save_lead_score_v2,public.claim_qualified_lead,public.finish_qualified_lead to service_role;
notify pgrst,'reload schema';
commit;
