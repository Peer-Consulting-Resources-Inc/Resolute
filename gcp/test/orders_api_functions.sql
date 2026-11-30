-- =====================================================================
-- GCP orders-API SQL dependencies -- TEST FIXTURE, DISPOSABLE DATABASES ONLY
-- =====================================================================
-- The deployed GCP orders API (services/api: routes/orders.js and its
-- repositories, reference commits 84eda073 / 348f5583) relies on three pieces
-- of the production GCP SQL that this repository's schema does not contain.
-- They are extracted VERBATIM from the reference GCP SQL (branch
-- integration/gcp-admin-reference-20261125, commit 9d167690). Nothing below the
-- extract markers is edited; each extract's sha256 is recorded so a reviewer
-- can check it against the source with git show.
--
-- NOT a migration and not for resolute_live (refused below). gcp/test/run.sh
-- applies it, as the schema owner, to disposable copies of its lineage and
-- production-shaped PostgreSQL 15 databases, then runs
-- services/api/__tests__/orders.integration.mjs against them.
--
-- Extracts (file, lines, what):
--   02_post_migrate.sql  1223-1323 02 §11.1 messages: author_id/request_id, guard_support_message, order_is_my_work, staff policies
--                        sha256 52f0a48332adce1efc826669661ca6801df2115db92850c37f1dd15088e521db
--   02_post_migrate.sql  1934-1970 02 §12.2 guard_payment_writes: a save that leaves the payment out keeps the stored one
--                        sha256 2f7cb229e319dc10824179e96e9d28e322f2e53c58f95d74a5932e021ea40e7b
--   02_post_migrate.sql  2494-2495 02 §14  client_contacts.archived_at (the live-contact filter placerFor reads)
--                        sha256 3fddd57cf99be0e8a6fda67991d444712a6770508aa73bfc1654210cae62b25a
--
-- Left out on purpose: the rest of 02 §11 (activity, notifications), §12
-- (payment_report / payment_verify and their marker writes -- no orders route
-- calls them, so no transaction here ever holds the marker) and §14 (contact
-- and company-profile guards, grants and views -- placerFor only reads).
-- =====================================================================
\set ON_ERROR_STOP on
\if :{?disposable_test_db}
\else
  \echo 'orders_api_functions.sql is a test fixture: apply it only to a disposable database (-v disposable_test_db=1)'
  do $$ begin raise exception 'refusing to run without -v disposable_test_db=1'; end $$;
\endif
do $$ begin
  if lower(current_database()) in ('resolute_live', 'resolute_prod') or current_database() !~ '^resolute_gcp_test' then
    raise exception 'orders_api_functions.sql: refusing database %', current_database();
  end if;
end $$;

begin;

-- ┌── EXTRACT 02 §11.1 messages: author_id/request_id, guard_support_message, order_is_my_work, staff policies
-- │ integration-reference/gcp-live/gcp/02_post_migrate.sql lines 1223-1323 @ 9d167690, verbatim; sha256 52f0a48332adce1efc826669661ca6801df2115db92850c37f1dd15088e521db
-- └──────────────────────────────────────────────────────────────────────────
-- 11.1 Messages ---------------------------------------------------------------
alter table public.support_messages add column if not exists author_id uuid references public.profiles(id) on delete set null;
alter table public.support_messages add column if not exists request_id uuid;
create unique index if not exists support_messages_request_idx
  on public.support_messages (author_id, request_id) where request_id is not null;

revoke all on table public.support_messages from public, anon, authenticated, service_role;
grant select on table public.support_messages to authenticated;
-- Only the columns a sender chooses; everything else is the server's.
grant insert (order_id, client_code, sender, visibility, body, request_id) on table public.support_messages to authenticated;

create or replace function public.guard_support_message()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $fn$
declare
  v_me    public.profiles;
  v_order public.orders;
begin
  if current_user <> 'authenticated' then
    return new;
  end if;
  select p.* into v_me from public.profiles p where p.id = auth.uid() and p.status = 'active';
  if v_me.id is null then
    raise exception 'messages: an active account is required' using errcode = '42501';
  end if;
  new.id := gen_random_uuid();
  new.created_at := clock_timestamp();
  new.author_id := v_me.id;
  new.author := v_me.name;
  new.sender := case when v_me.role = 'client' then 'client' else 'support' end;
  if new.attachment is not null then
    raise exception 'messages: attachments are not available yet' using errcode = '22023';
  end if;
  new.body := btrim(coalesce(new.body, ''), E' \t\r\n');
  if char_length(new.body) < 1 or char_length(new.body) > 4000 then
    raise exception 'messages: a message must be 1 to 4000 characters' using errcode = '22023';
  end if;
  if new.body ~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]' then
    raise exception 'messages: the message contains control characters' using errcode = '22023';
  end if;
  if new.order_id is not null then
    -- The order as the caller may see it (orders_read): its client code, never
    -- the submitted one.
    select o.* into v_order from public.orders o where o.id = new.order_id;
    if v_order.id is null or v_order.client_code is null then
      raise exception 'messages: order not found' using errcode = 'P0002';
    end if;
    new.client_code := v_order.client_code;
  elsif v_me.role = 'client' then
    new.client_code := v_me.client_code;
  elsif new.client_code is null
        or not exists (select 1 from public.support_messages m
                        where m.order_id is null and m.client_code = new.client_code) then
    -- Staff answer a client's existing support conversation; they never open
    -- one to an arbitrary client code.
    raise exception 'messages: conversation not found' using errcode = 'P0002';
  end if;
  if new.client_code is null then
    raise exception 'messages: conversation not found' using errcode = 'P0002';
  end if;
  return new;
end $fn$;

drop trigger if exists support_messages_guard on public.support_messages;
create trigger support_messages_guard
  before insert on public.support_messages
  for each row execute function public.guard_support_message();

-- A production user's conversations are those of their own work: an order on
-- their desk, or one whose stage plan names them (the work Admin assigned
-- them). Not every client's conversation because of the role, and never a
-- general support conversation -- those are the client's and Admin's.
create or replace function public.order_is_my_work(p_order_id text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, pg_temp
as $fn$
  select coalesce((
    select public.can_work_production()
       and ((o.assigned_to = 'user' and o.assigned_user_id = auth.uid())
            or (jsonb_typeof(o.workflow -> 'stagePlan') = 'object'
                and exists (select 1 from jsonb_each_text(o.workflow -> 'stagePlan') s where s.value = auth.uid()::text)))
      from public.orders o where o.id = p_order_id), false)
$fn$;

-- Staff read and note policies, narrowed from is_staff(): Admin reads every
-- conversation and may note any; a production user reads and notes only the
-- conversations of orders that are their work. The client policies and
-- support_admin_reply are unchanged.
drop policy if exists support_staff_read on public.support_messages;
create policy support_staff_read on public.support_messages for select
  using (public.is_admin() or (order_id is not null and public.order_is_my_work(order_id)));
drop policy if exists support_staff_note on public.support_messages;
create policy support_staff_note on public.support_messages for insert
  with check (sender = 'support' and visibility = 'internal'
              and (public.is_admin() or (order_id is not null and public.order_is_my_work(order_id))));

-- ┌── EXTRACT 02 §12.2 guard_payment_writes: a save that leaves the payment out keeps the stored one
-- │ integration-reference/gcp-live/gcp/02_post_migrate.sql lines 1934-1970 @ 9d167690, verbatim; sha256 2f7cb229e319dc10824179e96e9d28e322f2e53c58f95d74a5932e021ea40e7b
-- └──────────────────────────────────────────────────────────────────────────
-- 12.2 Only the payment functions write workflow.payment --------------------
create table if not exists auth.order_payment_writes (
  txid     bigint not null,
  order_id text   not null,
  primary key (txid, order_id)
);
revoke all on table auth.order_payment_writes from public, anon, authenticated, service_role;

create or replace function public.guard_payment_writes()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $fn$
declare
  v_old jsonb := case when tg_op = 'UPDATE' then old.workflow -> 'payment' end;
begin
  if auth.uid() is null
     or (new.workflow -> 'payment') is not distinct from v_old
     or exists (select 1 from auth.order_payment_writes w where w.txid = txid_current() and w.order_id = new.id) then
    return new;
  end if;
  -- A whole-workflow save that leaves the payment out keeps the stored one.
  if v_old is not null and not (coalesce(new.workflow, '{}'::jsonb) ? 'payment') then
    new.workflow := jsonb_set(coalesce(new.workflow, '{}'::jsonb), '{payment}', v_old, true);
    return new;
  end if;
  raise exception 'payments: a payment is reported by the client and verified by the billing owner, through the payment endpoints only'
    using errcode = '42501';
end $fn$;

-- Named to fire after orders_guard_payment_confirmation (triggers run in name
-- order), so a forged confirmation is refused for that reason first.
drop trigger if exists orders_guard_payment_writes on public.orders;
create trigger orders_guard_payment_writes
  before insert or update on public.orders
  for each row execute function public.guard_payment_writes();

-- ┌── EXTRACT 02 §14  client_contacts.archived_at (the live-contact filter placerFor reads)
-- │ integration-reference/gcp-live/gcp/02_post_migrate.sql lines 2494-2495 @ 9d167690, verbatim; sha256 3fddd57cf99be0e8a6fda67991d444712a6770508aa73bfc1654210cae62b25a
-- └──────────────────────────────────────────────────────────────────────────
alter table public.client_contacts add column if not exists archived_at timestamptz;
create index if not exists client_contacts_live_idx on public.client_contacts (client_code, name) where archived_at is null;

commit;
