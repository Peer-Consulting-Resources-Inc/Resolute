-- =====================================================================
-- 20261201000000 -- additional fees on the GCP production activity model
-- =====================================================================
-- Follows 20261124000000 (which created the fee functions) on a database that
-- carries the production GCP activity model (gcp/02_post_migrate.sql §11-§12:
-- structured order_events with `kind`, no INSERT on order_events for any
-- session role, in-app `notifications`). There, 20261124000000's fee
-- functions fail closed: the raise writes order_events directly (permission
-- denied for `authenticated`) and the resolution's kind-less audit row is
-- dropped by order_events_structured, so gcp_resolve_order_charge aborts.
--
-- Fix, in the database's own pattern (orders_activity_update records every
-- order change from the committed row; nothing outside the database writes
-- the trail):
--   * orders_charge_activity  AFTER UPDATE OF workflow ON orders, SECURITY
--     DEFINER -- for each fee newly raised / approved / declined it records a
--     structured event (kind charge.raised | charge.approved | charge.declined,
--     audience 'all', meta {chargeId,label,amount}) and the in-app
--     notifications: the client company's users for a raise (they must act),
--     the admin tier for a decision (B1 §6). A raise names no staff member to
--     the client (actor 'Resolute'), as on the Supabase path.
--   * guard_charge_resolution BEFORE UPDATE OF workflow ON orders, SECURITY
--     INVOKER -- a session role (`authenticated`) may not move a fee out of
--     'pending' unless it is the client (B1 §3.2: staff never approve on a
--     client's behalf). The fee functions run as the owner and pass.
--   * gcp_raise_order_charge  unchanged contract and checks, SECURITY INVOKER
--     (the orders UPDATE policies stay the guard); it no longer inserts the
--     event itself -- the trigger records it.
--   * gcp_resolve_order_charge  unchanged contract; finds the trigger's
--     structured event (kind + meta.chargeId) instead of a kind-less row, then
--     enqueues charge.approved|declined exactly as before (B1 §6).
--
-- Permissions are NOT widened: no table grant changes; the two trigger
-- functions are executable by no session role; the two entry points keep
-- EXECUTE for `authenticated` only. resolve_order_charge and
-- admin_create_client are untouched.
--
-- Production-only: refuses a database without the activity model or without
-- 20261124000000. One transaction; dry run unless  -v apply=true -v confirm_db=<db>
-- (gcp/migrate.sh passes both). Idempotent: re-running replaces the same
-- definitions. Run as the owner of public.orders.
-- =====================================================================
\set ON_ERROR_STOP on
\if :{?apply}
\else
  \set apply false
\endif
\if :{?confirm_db}
\else
  \set confirm_db ''
\endif

begin;
set local lock_timeout = '5s';
set local statement_timeout = '5min';
set local search_path = pg_catalog, pg_temp;
select set_config('resolute_mig.apply', :'apply', true),
       set_config('resolute_mig.confirm_db', :'confirm_db', true);

-- ── 0. Prerequisites ──────────────────────────────────────────────────────
do $guard$
declare
  problems text[] := '{}';
  apply    boolean;
  v_owner  name;
  f        text;
begin
  begin
    apply := current_setting('resolute_mig.apply')::boolean;
  exception when others then
    raise exception 'migration: -v apply must be true or false (got %)', current_setting('resolute_mig.apply');
  end;
  if apply and current_setting('resolute_mig.confirm_db') is distinct from current_database() then
    problems := problems || format('apply=true needs -v confirm_db=%s (got %L)', current_database(),
                                   current_setting('resolute_mig.confirm_db'));
  end if;
  if current_setting('server_version_num')::int < 150000 then
    problems := problems || format('PostgreSQL 15+ required (server is %s)', current_setting('server_version'));
  end if;

  select pg_get_userbyid(c.relowner) into v_owner from pg_class c where c.oid = to_regclass('public.orders');
  if v_owner is null then
    problems := problems || 'table public.orders is missing'::text;
  elsif not pg_has_role(current_user, v_owner, 'MEMBER') then
    problems := problems || format('run as the owner of public.orders (%s); current_user %s is not a member', v_owner, current_user);
  end if;
  if exists (select 1 from pg_class where oid = to_regclass('public.orders') and relforcerowsecurity) then
    problems := problems || 'public.orders has FORCE ROW LEVEL SECURITY: the SECURITY DEFINER trigger would see nothing'::text;
  end if;

  -- The production activity model (02 §11) and 20261124000000.
  foreach f in array array[
    'auth.uid()', 'public.is_admin()', 'public.is_staff()', 'public.my_client_code()',
    'public.activity_record(text,text,text,text,jsonb)',
    'public.notify_profiles(uuid[],text,text,text,text,text,text,bigint,uuid)',
    'public.notify_admin_ids()', 'public.notify_client_ids(text)',
    'public.order_events_structured()',
    'public.enqueue_notification(text,text,jsonb,text,text,public.user_role[])',
    'public.resolve_order_charge(text,text,text)',
    'public.gcp_raise_order_charge(text,text,numeric)',
    'public.gcp_resolve_order_charge(text,text,text)'] loop
    if to_regprocedure(f) is null then
      problems := problems || format('missing function %s', f);
    end if;
  end loop;
  if to_regclass('public.notifications') is null then
    problems := problems || 'missing table public.notifications (02 §11.3)'::text;
  end if;
  foreach f in array array['kind', 'meta', 'actor_id', 'actor_email', 'audience'] loop
    if not exists (select 1 from pg_attribute where attrelid = to_regclass('public.order_events')
                    and attname = f and not attisdropped) then
      problems := problems || format('missing column public.order_events.%s (02 §11.2)', f);
    end if;
  end loop;
  if not exists (select 1 from pg_trigger where tgrelid = to_regclass('public.order_events')
                  and tgname = 'order_events_structured' and not tgisinternal) then
    problems := problems || 'order_events_structured trigger missing: this database is not on the GCP activity model'::text;
  end if;
  if (select count(*) from public.notification_types where key in ('charge.approved', 'charge.declined')) <> 2 then
    problems := problems || 'notification_types charge.approved / charge.declined missing (20261124000000)'::text;
  end if;

  if cardinality(problems) > 0 then
    raise exception 'migration 20261201000000: prerequisite(s) not met:%', E'\n  - ' || array_to_string(problems, E'\n  - ');
  end if;
end
$guard$;

-- ── 1. Raise: unchanged checks, the event comes from the trigger ──────────
create or replace function public.gcp_raise_order_charge(p_order_id text, p_label text, p_amount numeric)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_label  text := btrim(coalesce(p_label, ''));
  v_name   text;
  v_role   text;
  v_charge jsonb;
  v_rows   int;
begin
  if auth.uid() is null then
    raise exception 'gcp_raise_order_charge: not authenticated' using errcode = '42501';
  end if;
  if not public.is_staff() then
    raise exception 'gcp_raise_order_charge: only staff can raise a fee' using errcode = '42501';
  end if;
  if length(v_label) < 1 or length(v_label) > 120 then
    raise exception 'gcp_raise_order_charge: label must be 1-120 characters' using errcode = '22023';
  end if;
  if p_amount is null or not (p_amount > 0 and p_amount <= 1000000) then
    raise exception 'gcp_raise_order_charge: amount must be a positive number up to 1000000 (got %)', p_amount
      using errcode = '22023';
  end if;

  -- Visible under orders_read? A row the caller cannot see is "not found".
  perform 1 from public.orders where id = p_order_id;
  if not found then
    raise exception 'gcp_raise_order_charge: order % not found', p_order_id using errcode = 'P0002';
  end if;

  select name, role::text into v_name, v_role from public.profiles where id = auth.uid();

  v_charge := jsonb_build_object(
    'id',           'chg_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 16),
    'label',        v_label,
    'amount',       p_amount,
    'raisedBy',     coalesce(nullif(v_name, ''), 'Resolute'),
    'raisedByRole', v_role,
    'raisedAt',     to_char(now() at time zone 'UTC', 'YYYY-MM-DD'),
    'status',       'pending',
    'resolvedAt',   null);

  -- Append under the caller's UPDATE policy and the row lock (two concurrent
  -- raises both land). orders_charge_activity records the event and tells the
  -- client in the same transaction.
  update public.orders
     set workflow = jsonb_set(coalesce(workflow, '{}'::jsonb), '{pendingCharges}',
                              coalesce(workflow->'pendingCharges', '[]'::jsonb) || jsonb_build_array(v_charge),
                              true)
   where id = p_order_id;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    raise exception 'gcp_raise_order_charge: you cannot modify order %', p_order_id using errcode = '42501';
  end if;

  return v_charge;
end;
$$;

-- ── 2. Resolve: same decision path; the audit event is the trigger's ──────
create or replace function public.gcp_resolve_order_charge(p_order_id text, p_charge_id text, p_decision text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_type     text;
  v_before   bigint[];
  v_event    public.order_events%rowtype;
  v_order    public.orders%rowtype;
  v_charge   jsonb;
  v_client   text;
  v_notified int;
begin
  if auth.uid() is null then
    raise exception 'gcp_resolve_order_charge: not authenticated' using errcode = '42501';
  end if;
  if p_decision is null or p_decision not in ('approved', 'declined') then
    raise exception 'gcp_resolve_order_charge: decision must be approved or declined (got %)', p_decision
      using errcode = '22023';
  end if;
  if public.my_client_code() is null then
    raise exception 'gcp_resolve_order_charge: only the owning client can resolve a fee' using errcode = '42501';
  end if;

  v_type := case p_decision when 'approved' then 'charge.approved' else 'charge.declined' end;
  if not exists (select 1 from public.notification_types where key = v_type) then
    raise exception 'gcp_resolve_order_charge: notification type % is not installed', v_type using errcode = '55000';
  end if;

  select coalesce(array_agg(id), '{}') into v_before
    from public.order_events where order_id = p_order_id;

  -- The decision itself: own order (my_client_code()), pending only, row lock.
  -- Its UPDATE fires orders_charge_activity, which records the structured event
  -- and tells the admin tier in-app.
  perform public.resolve_order_charge(p_order_id, p_charge_id, p_decision);

  select * into v_order from public.orders where id = p_order_id;
  select c into v_charge
    from jsonb_array_elements(coalesce(v_order.workflow->'pendingCharges', '[]'::jsonb)) c
   where c->>'id' = p_charge_id
   limit 1;
  select name into v_client from public.clients where code = v_order.client_code;

  select * into v_event
    from public.order_events
   where order_id = p_order_id
     and id <> all (v_before)
     and kind = v_type
     and meta->>'chargeId' = p_charge_id
   order by id desc
   limit 1;
  if not found then
    raise exception 'gcp_resolve_order_charge: resolution of % on % left no audit event', p_charge_id, p_order_id;
  end if;

  -- Unchanged (B1 §6): the admin tier's charge.approved|declined, explicitly.
  v_notified := public.enqueue_notification(
    v_type, p_order_id,
    jsonb_build_object(
      'orderId',      p_order_id,
      'action',       v_event.action,
      'actor',        v_event.actor,
      'occurredAt',   v_event.created_at,
      'clientName',   v_client,
      'clientCode',   v_order.client_code,
      'clientFileNo', v_order.client_file_no,
      'orderType',    v_order.type,
      'state',        v_order.state,
      'county',       v_order.county,
      'priority',     v_order.priority,
      'status',       v_order.status,
      'assignedTo',   v_order.assigned_to,
      'eta',          v_order.eta),
    v_event.id::text,
    null);

  return jsonb_build_object(
    'orderId',    p_order_id,
    'chargeId',   p_charge_id,
    'decision',   p_decision,
    'amount',     v_charge->'amount',
    'resolvedAt', v_charge->>'resolvedAt',
    'eventId',    v_event.id,
    'notified',   v_notified);
end;
$$;

-- ── 3. Only the client decides a fee (B1 §3.2), at the row ────────────────
-- SECURITY INVOKER, like guard_support_message: it judges the role that is
-- actually writing. The fee functions write as the table owner and pass; a
-- session role writing the order directly (a staff whole-order save) may add
-- a pending fee but may not approve or decline one.
create or replace function public.guard_charge_resolution()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $fn$
begin
  if current_user <> 'authenticated' then
    return new;
  end if;
  if public.my_client_code() is null and exists (
       select 1
         from jsonb_array_elements(case when jsonb_typeof(new.workflow->'pendingCharges') = 'array'
                                        then new.workflow->'pendingCharges' else '[]'::jsonb end) c
         join jsonb_array_elements(case when jsonb_typeof(old.workflow->'pendingCharges') = 'array'
                                        then old.workflow->'pendingCharges' else '[]'::jsonb end) o
           on o->>'id' = c->>'id'
        where coalesce(o->>'status', 'pending') = 'pending'
          and coalesce(c->>'status', 'pending') in ('approved', 'declined')) then
    raise exception 'orders: only the client approves or declines an additional fee' using errcode = '42501';
  end if;
  return new;
end $fn$;

-- ── 4. The trail and the notifications, from the committed change ─────────
create or replace function public.orders_charge_activity()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $fn$
declare
  c        jsonb;
  o        jsonb;
  v_status text;
  v_amount text;
  v_label  text;
  v_meta   jsonb;
  v_me     public.profiles;
  v_event  bigint;
begin
  for c in
    select value from jsonb_array_elements(case when jsonb_typeof(new.workflow->'pendingCharges') = 'array'
                                                then new.workflow->'pendingCharges' else '[]'::jsonb end)
  loop
    continue when c->>'id' is null;
    o := null;
    select value into o
      from jsonb_array_elements(case when jsonb_typeof(old.workflow->'pendingCharges') = 'array'
                                     then old.workflow->'pendingCharges' else '[]'::jsonb end)
     where value->>'id' = c->>'id'
     limit 1;
    v_status := coalesce(c->>'status', 'pending');
    v_amount := to_char(coalesce(case when jsonb_typeof(c->'amount') in ('number', 'string')
                                      and (c->>'amount') ~ '^\s*-?[0-9]+(\.[0-9]+)?\s*$'
                                      then (c->>'amount')::numeric end, 0), 'FM999,999,990.00');
    v_label  := coalesce(nullif(btrim(c->>'label'), ''), 'Additional fee');
    v_meta   := jsonb_build_object('chargeId', c->>'id', 'label', v_label, 'amount', c->'amount');

    if o is null and v_status = 'pending' then
      -- Raised. The client-facing line names no staff member (actor 'Resolute');
      -- who raised it is kept in actor_id / actor_email, which no session role reads.
      select p.* into v_me from public.profiles p where p.id = auth.uid();
      insert into public.order_events (order_id, kind, type, audience, action, actor, actor_id, actor_email, meta)
      values (new.id, 'charge.raised', 'status', 'all',
              format('Additional fee of $%s requested on %s — awaiting approval', v_amount, new.id),
              'Resolute', v_me.id, case when v_me.role = 'client' then null else v_me.email end, v_meta)
      returning id into v_event;
      perform public.notify_profiles(public.notify_client_ids(new.client_code), 'charge.raised', new.id, 'order',
        format('Additional fee awaiting your approval on %s', new.id),
        format('%s — $%s', v_label, v_amount), 'evt:' || v_event, v_event);

    elsif o is not null and coalesce(o->>'status', 'pending') = 'pending' and v_status in ('approved', 'declined') then
      -- Decided (only the client gets here: guard_charge_resolution).
      v_event := public.activity_record(new.id, 'charge.' || v_status, 'all',
        format('Client %s an additional fee of $%s on %s', v_status, v_amount, new.id), v_meta);
      perform public.notify_profiles(public.notify_admin_ids(), 'charge.' || v_status, new.id, 'order',
        format('Client %s a fee on %s', v_status, new.id),
        format('%s — $%s', v_label, v_amount), 'evt:' || v_event, v_event);
    end if;
  end loop;
  return null;
end $fn$;

drop trigger if exists guard_charge_resolution on public.orders;
create trigger guard_charge_resolution
  before update of workflow on public.orders
  for each row
  when (old.workflow->'pendingCharges' is distinct from new.workflow->'pendingCharges')
  execute function public.guard_charge_resolution();

drop trigger if exists orders_charge_activity on public.orders;
create trigger orders_charge_activity
  after update of workflow on public.orders
  for each row
  when (old.workflow->'pendingCharges' is distinct from new.workflow->'pendingCharges')
  execute function public.orders_charge_activity();

-- ── 5. Privileges: nothing widened ────────────────────────────────────────
revoke all on function public.orders_charge_activity() from public, anon, authenticated, service_role;
revoke all on function public.guard_charge_resolution() from public, anon, authenticated, service_role;
revoke all on function public.gcp_raise_order_charge(text,text,numeric) from public, anon, service_role;
revoke all on function public.gcp_resolve_order_charge(text,text,text) from public, anon, service_role;
grant execute on function public.gcp_raise_order_charge(text,text,numeric) to authenticated;
grant execute on function public.gcp_resolve_order_charge(text,text,text) to authenticated;

comment on function public.orders_charge_activity() is
  'Records charge.raised / charge.approved / charge.declined (order_events, kind + meta.chargeId) and the in-app '
  'notifications for each fee change of an order (gcp/migrations/20261201000000). Not executable by any session role.';
comment on function public.guard_charge_resolution() is
  'A session role other than the order''s client may not move an additional fee out of pending (B1 §3.2).';

-- ── 6. Post-conditions ────────────────────────────────────────────────────
do $post$
declare problems text[] := '{}';
begin
  if not has_function_privilege('authenticated', 'public.gcp_raise_order_charge(text,text,numeric)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.gcp_resolve_order_charge(text,text,text)', 'EXECUTE') then
    problems := problems || 'authenticated lost EXECUTE on a fee entry point'::text;
  end if;
  if has_function_privilege('authenticated', 'public.orders_charge_activity()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.guard_charge_resolution()', 'EXECUTE')
     or has_function_privilege('anon', 'public.gcp_resolve_order_charge(text,text,text)', 'EXECUTE') then
    problems := problems || 'a trigger function or entry point is executable by a role that must not run it'::text;
  end if;
  if has_table_privilege('authenticated', 'public.order_events', 'INSERT')
     or has_table_privilege('authenticated', 'public.notifications', 'INSERT')
     or has_function_privilege('authenticated', 'public.activity_record(text,text,text,text,jsonb)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.notify_profiles(uuid[],text,text,text,text,text,text,bigint,uuid)', 'EXECUTE') then
    problems := problems || 'authenticated can write the trail or notifications directly'::text;
  end if;
  if (select prosecdef from pg_proc where oid = 'public.gcp_raise_order_charge(text,text,numeric)'::regprocedure)
     or not (select prosecdef from pg_proc where oid = 'public.orders_charge_activity()'::regprocedure)
     or (select prosecdef from pg_proc where oid = 'public.guard_charge_resolution()'::regprocedure) then
    problems := problems || 'security mode drifted (raise must be INVOKER, the activity trigger DEFINER, the guard INVOKER)'::text;
  end if;
  if (select count(*) from pg_trigger where tgrelid = 'public.orders'::regclass and not tgisinternal
        and tgname in ('guard_charge_resolution', 'orders_charge_activity')) <> 2 then
    problems := problems || 'triggers not installed'::text;
  end if;
  if cardinality(problems) > 0 then
    raise exception 'migration 20261201000000: post-condition(s) failed:%', E'\n  - ' || array_to_string(problems, E'\n  - ');
  end if;
  raise notice 'post-conditions ok: gcp_raise_order_charge, gcp_resolve_order_charge, guard_charge_resolution, orders_charge_activity';
end
$post$;

\if :apply
commit;
\echo 'migration 20261201000000: APPLIED (committed)'
\else
rollback;
\echo 'migration 20261201000000: DRY RUN -- rolled back, nothing changed'
\endif
