-- =====================================================================
-- GCP order-documents SQL -- TEST FIXTURE, DISPOSABLE DATABASES ONLY
-- =====================================================================
-- The deployed GCP document routes (services/api routes/documentFiles.js and
-- repositories/documents.js, reference 84eda073) run on section 10 of the
-- production GCP SQL, which this repository's schema does not contain. It is
-- extracted VERBATIM from the reference GCP SQL (branch
-- integration/gcp-admin-reference-20261125, commit 9d167690): the body between
-- that section's own begin/commit. Nothing below the extract marker is edited;
-- its sha256 is recorded so a reviewer can check it against the source.
--
-- NOT a migration and not for resolute_live (refused below). gcp/test/run.sh
-- applies it, as the schema owner, to disposable copies of its lineage and
-- production-shaped PostgreSQL 15 databases, then runs
-- services/api/__tests__/documentFiles.integration.mjs against them.
--
-- Extract (file, lines, what):
--   02_post_migrate.sql   656-1160 02 §10  order_documents, its read policy, the document_* functions, guard_order_documents
--                        sha256 532eb43b7a6b5e8bf75004642589d3bccc5808804af61c43459dde29647abc3b
--
-- Left out: the section's header comment (617-653) and its begin/commit (654,
-- 1162). Not covered by the suite: removing a check scan, whose rule reads
-- order_events.kind/meta from section 11.2 (not applied here).
-- =====================================================================
\set ON_ERROR_STOP on
\if :{?disposable_test_db}
\else
  \echo 'documents_api_functions.sql is a test fixture: apply it only to a disposable database (-v disposable_test_db=1)'
  do $$ begin raise exception 'refusing to run without -v disposable_test_db=1'; end $$;
\endif
do $$ begin
  if lower(current_database()) in ('resolute_live', 'resolute_prod') or current_database() !~ '^resolute_gcp_test' then
    raise exception 'documents_api_functions.sql: refusing database %', current_database();
  end if;
end $$;

begin;

-- ┌── EXTRACT 02 §10  order_documents, its read policy, the document_* functions, guard_order_documents
-- │ integration-reference/gcp-live/gcp/02_post_migrate.sql lines 656-1160 @ 9d167690, verbatim; sha256 532eb43b7a6b5e8bf75004642589d3bccc5808804af61c43459dde29647abc3b
-- └──────────────────────────────────────────────────────────────────────────
create table if not exists public.order_documents (
  id           uuid primary key default gen_random_uuid(),
  order_id     text not null references public.orders(id) on delete cascade,
  kind         text not null,
  object_name  text not null unique,
  filename     text not null check (filename ~ '^[^/\\[:cntrl:]]{1,200}$' and filename !~ '^\.'),
  content_type text not null
               check (content_type in ('application/pdf', 'application/msword',
                 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                 'image/jpeg', 'image/png', 'image/tiff')),
  size_bytes   bigint check (size_bytes between 1 and 26214400),
  sha256       text check (sha256 ~ '^[0-9a-f]{64}$'),
  status       text not null default 'uploading'
               check (status in ('uploading', 'stored', 'failed', 'deleting', 'deleted')),
  uploaded_by  uuid references public.profiles(id) on delete set null,
  created_at   timestamptz not null default now(),
  stored_at    timestamptz,
  deleted_by   uuid references public.profiles(id) on delete set null,
  deleted_at   timestamptz,
  constraint order_documents_object_name check (object_name = 'orders/' || order_id || '/' || id::text),
  constraint order_documents_stored_complete
    check (status not in ('stored', 'deleting', 'deleted') or (size_bytes is not null and sha256 is not null and stored_at is not null))
);
create index if not exists order_documents_order_idx on public.order_documents (order_id, kind) where status = 'stored';
-- 'check': the scan of a client's check, for its payment report (section 12).
alter table public.order_documents drop constraint if exists order_documents_kind_check;
alter table public.order_documents add constraint order_documents_kind_check
  check (kind in ('client', 'screener', 'examiner', 'title_search', 'supplementary', 'commitment', 'check'));

alter table public.order_documents enable row level security;
revoke all on table public.order_documents from public, anon, authenticated, service_role;
grant select on table public.order_documents to authenticated;

drop policy if exists order_documents_read on public.order_documents;
create policy order_documents_read on public.order_documents for select to authenticated
  using (
    status = 'stored'
    and (
      (public.is_staff() and order_documents.kind <> 'check')
      or (order_documents.kind = 'check' and public.is_admin() and public.can_confirm_payments())
      or exists (select 1 from public.orders o
                  where o.id = order_documents.order_id
                    and o.client_code = public.my_client_code()
                    and (order_documents.kind in ('client', 'check')
                         or (order_documents.kind = 'commitment'
                             and o.workflow -> 'commitmentDoc' ->> 'documentId' = order_documents.id::text)))
    )
  );

-- The stage an order is waiting on: the first unstamped stage of its effective
-- sequence (QC stages only when the plan assigns them). Mirrors stageSequence()
-- / nextRoleFor() in packages/domain and the sequence in guard_order_handoff.
create or replace function public.order_due_stage(p_completed jsonb, p_plan jsonb)
returns text
language sql
immutable
set search_path = pg_catalog, pg_temp
as $fn$
  select t.s
    from unnest(array['screener', 'examiner', 'searchqc', 'typer', 'qc', 'delivery']) with ordinality as t(s, ord)
   where (coalesce(p_completed, '{}'::jsonb) ->> t.s) is null
     and (t.s not in ('searchqc', 'qc')
          or (jsonb_typeof(p_plan) = 'object' and nullif(p_plan ->> t.s, '') is not null))
   order by t.ord
   limit 1
$fn$;

-- The pipeline stage a document kind belongs to (null for client attachments).
create or replace function public.document_kind_stage(p_kind text)
returns text
language sql
immutable
set search_path = pg_catalog, pg_temp
as $fn$
  select case p_kind
    when 'screener' then 'screener'
    when 'examiner' then 'examiner'
    when 'title_search' then 'typer'
    when 'supplementary' then 'typer'
    when 'commitment' then 'typer'
  end
$fn$;

-- The reference a workflow carries for a stored document: built from this table
-- only, in the shape the portal's document components already use.
create or replace function public.document_ref(d public.order_documents)
returns jsonb
language sql
immutable
set search_path = pg_catalog, pg_temp
as $fn$
  select jsonb_build_object(
    'id', d.id, 'documentId', d.id, 'name', d.filename, 'size', d.size_bytes, 'status', 'done',
    'type', case d.content_type
              when 'application/pdf' then 'pdf'
              when 'application/msword' then 'word'
              when 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' then 'word'
              else 'other' end)
$fn$;

-- May the caller add or remove a document of this kind on this order now?
-- Internal: called by the definer functions below with the locked order row.
-- Strictly true or false: a NULL anywhere (no desk, no owner) is a refusal.
create or replace function public.document_write_allowed(p_order public.orders, p_kind text)
returns boolean
language sql
stable
set search_path = pg_catalog, public, pg_temp
as $fn$
  select coalesce(case
    -- an admin: any document except a check scan, which only the client adds
    when public.is_admin() then p_kind <> 'check'
    when p_kind = 'client' then
      not public.is_staff()
      and public.my_client_code() is not null
      and p_order.client_code = public.my_client_code()
      and p_order.status::text not in ('delivered', 'cancelled')
    -- a client's check scan: its own delivered (invoiced) order, not yet paid
    when p_kind = 'check' then
      not public.is_staff()
      and public.my_client_code() is not null
      and p_order.client_code = public.my_client_code()
      and p_order.status::text = 'delivered'
      and coalesce(p_order.workflow -> 'payment' ->> 'status', 'unpaid') <> 'confirmed'
    else
      public.can_work_production()
      and p_order.assigned_to = 'user'::public.user_role
      and p_order.assigned_user_id = auth.uid()
      and public.document_kind_stage(p_kind) is not null
      and public.document_kind_stage(p_kind)
          = public.order_due_stage(p_order.completed_dates, p_order.workflow -> 'stagePlan')
  end, false)
$fn$;

-- Content types accepted for each kind (signatures are checked by the API).
create or replace function public.document_type_allowed(p_kind text, p_content_type text)
returns boolean
language sql
immutable
set search_path = pg_catalog, pg_temp
as $fn$
  select coalesce(case
    when p_kind = 'commitment' then p_content_type = 'application/pdf'
    when p_kind = 'check' then p_content_type in ('application/pdf', 'image/jpeg', 'image/png', 'image/tiff')
    when p_kind = 'client' then p_content_type in ('application/pdf', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'image/jpeg', 'image/png', 'image/tiff')
    when p_kind in ('screener', 'examiner', 'title_search', 'supplementary') then p_content_type in ('application/pdf',
      'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    else false
  end, false)
$fn$;

create or replace function public.document_begin_upload(p_order_id text, p_kind text, p_filename text, p_content_type text)
returns table (out_id uuid, out_object_name text)
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $fn$
declare
  v_order public.orders;
  v_id    uuid := gen_random_uuid();
  v_count int;
begin
  if auth.uid() is null then
    raise exception 'documents: an authenticated user is required' using errcode = '42501';
  end if;
  if p_kind is null or public.document_type_allowed(p_kind, 'application/pdf') is not true then
    raise exception 'documents: unknown document kind' using errcode = '22023';
  end if;
  if p_filename is null or p_filename !~ '^[^/\\[:cntrl:]]{1,200}$' or p_filename ~ '^\.' then
    raise exception 'documents: invalid file name' using errcode = '22023';
  end if;
  if public.document_type_allowed(p_kind, p_content_type) is not true then
    raise exception 'documents: this file type is not accepted for this document' using errcode = '22023';
  end if;
  -- The order as the caller may see it (orders_read), locked against a
  -- concurrent stage move while the authority is decided.
  select o.* into v_order
    from public.orders o
   where o.id = p_order_id
     and (public.is_staff() or (public.my_client_code() is not null and o.client_code = public.my_client_code()))
     for share;
  if not found then
    raise exception 'documents: order not found' using errcode = 'P0002';
  end if;
  if public.document_write_allowed(v_order, p_kind) is not true then
    raise exception 'documents: you may not add this document to this order now' using errcode = '42501';
  end if;
  select count(*) into v_count
    from public.order_documents d
   where d.order_id = v_order.id and d.status in ('uploading', 'stored');
  if v_count >= 50 then
    raise exception 'documents: this order already has the maximum number of documents' using errcode = '55000';
  end if;
  insert into public.order_documents (id, order_id, kind, object_name, filename, content_type, uploaded_by)
  values (v_id, v_order.id, p_kind, 'orders/' || v_order.id || '/' || v_id::text, p_filename, p_content_type, auth.uid());
  return query select v_id, 'orders/' || v_order.id || '/' || v_id::text;
end $fn$;

create or replace function public.document_finish_upload(p_id uuid, p_size bigint, p_sha256 text, p_content_type text)
returns setof public.order_documents
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $fn$
declare
  v_doc   public.order_documents;
  v_order public.orders;
begin
  if auth.uid() is null then
    raise exception 'documents: an authenticated user is required' using errcode = '42501';
  end if;
  select d.* into v_doc from public.order_documents d where d.id = p_id for update;
  if not found or v_doc.uploaded_by is distinct from auth.uid() then
    raise exception 'documents: upload not found' using errcode = 'P0002';
  end if;
  if v_doc.status <> 'uploading' then
    raise exception 'documents: this upload is no longer in progress' using errcode = '55000';
  end if;
  if p_content_type is distinct from v_doc.content_type then
    raise exception 'documents: the file type does not match the upload' using errcode = '22023';
  end if;
  if p_size is null or p_size < 1 or p_size > 26214400 or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'documents: invalid size or checksum' using errcode = '22023';
  end if;
  -- Re-decide the authority at completion: the order may have moved on.
  select o.* into v_order from public.orders o where o.id = v_doc.order_id for update;
  if not found or public.document_write_allowed(v_order, v_doc.kind) is not true then
    raise exception 'documents: you may no longer add this document to this order' using errcode = '42501';
  end if;
  update public.order_documents
     set status = 'stored', size_bytes = p_size, sha256 = p_sha256, stored_at = now()
   where id = p_id
  returning * into v_doc;
  -- A client attachment is listed on the order at once (clients cannot write
  -- orders themselves); the reference is built from this row.
  if v_doc.kind = 'client' then
    update public.orders
       set workflow = jsonb_set(coalesce(workflow, '{}'::jsonb), '{clientDocs}',
             (case when jsonb_typeof(workflow -> 'clientDocs') = 'array' then workflow -> 'clientDocs' else '[]'::jsonb end)
             || jsonb_build_array(public.document_ref(v_doc)), true)
     where id = v_order.id;
  end if;
  return next v_doc;
end $fn$;

-- The uploader marks an unfinished upload failed; returns the object name for
-- clean-up (idempotent for an already failed one).
create or replace function public.document_fail_upload(p_id uuid)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $fn$
declare v_doc public.order_documents;
begin
  if auth.uid() is null then
    raise exception 'documents: an authenticated user is required' using errcode = '42501';
  end if;
  select d.* into v_doc from public.order_documents d where d.id = p_id for update;
  if not found or v_doc.uploaded_by is distinct from auth.uid() or v_doc.status not in ('uploading', 'failed') then
    raise exception 'documents: upload not found' using errcode = 'P0002';
  end if;
  update public.order_documents set status = 'failed' where id = p_id;
  return v_doc.object_name;
end $fn$;

-- Is this document referenced by the order's workflow?
create or replace function public.document_referenced(p_workflow jsonb, p_id uuid)
returns boolean
language sql
immutable
set search_path = pg_catalog, pg_temp
as $fn$
  select coalesce(p_workflow -> 'screenerDoc' ->> 'documentId' = p_id::text, false)
      or coalesce(p_workflow -> 'examinerDoc' ->> 'documentId' = p_id::text, false)
      or coalesce(p_workflow -> 'commitmentDoc' ->> 'documentId' = p_id::text, false)
      or coalesce(p_workflow -> 'payment' -> 'checkDoc' ->> 'documentId' = p_id::text, false)
      or exists (select 1
                   from jsonb_array_elements(case when jsonb_typeof(p_workflow -> 'clientDocs') = 'array'
                                                  then p_workflow -> 'clientDocs' else '[]'::jsonb end) e
                  where e ->> 'documentId' = p_id::text)
$fn$;

-- Removal, phase 1: authorize and mark 'deleting'; returns the object name.
-- Never for a document whose stage is complete, or one the workflow still
-- references (a client's own attachment is unlisted by phase 2 instead).
create or replace function public.document_begin_delete(p_id uuid)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $fn$
declare
  v_doc   public.order_documents;
  v_order public.orders;
begin
  if auth.uid() is null then
    raise exception 'documents: an authenticated user is required' using errcode = '42501';
  end if;
  select d.* into v_doc from public.order_documents d where d.id = p_id and d.status = 'stored' for update;
  if found then
    select o.* into v_order from public.orders o where o.id = v_doc.order_id for update;
  end if;
  -- Hidden and absent are the same answer (the read policy's rule).
  if v_doc.id is null or ((public.is_staff() and v_doc.kind <> 'check')
       or (v_doc.kind = 'check' and public.is_admin() and public.can_confirm_payments())
       or (public.my_client_code() is not null and v_order.client_code = public.my_client_code() and v_doc.kind in ('client', 'check'))) is not true then
    raise exception 'documents: document not found' using errcode = 'P0002';
  end if;
  -- Record integrity first (for anyone who can see the document), then authority.
  if v_doc.kind = 'client' then
    if v_order.status::text in ('delivered', 'cancelled') then
      raise exception 'documents: the order is closed; its documents are part of the record' using errcode = '55000';
    end if;
  elsif v_doc.kind = 'check' then
    -- Once a payment report named it (now or in a report later bounced), the
    -- scan is evidence in the billing trail (section 12).
    if public.document_referenced(v_order.workflow, v_doc.id) is not false
       or exists (select 1 from public.order_events e
                   where e.order_id = v_doc.order_id and e.kind = 'payment.reported'
                     and e.meta ->> 'checkDocumentId' = v_doc.id::text) then
      raise exception 'documents: the check scan belongs to a reported payment; it is part of the record' using errcode = '55000';
    end if;
  else
    if (v_order.completed_dates ->> public.document_kind_stage(v_doc.kind)) is not null then
      raise exception 'documents: the stage is complete; its documents are part of the order record' using errcode = '55000';
    end if;
    if public.document_referenced(v_order.workflow, v_doc.id) is not false then
      raise exception 'documents: the order references this document' using errcode = '55000';
    end if;
  end if;
  if (public.is_admin() or (v_doc.uploaded_by = auth.uid() and public.document_write_allowed(v_order, v_doc.kind))) is not true then
    raise exception 'documents: you may not remove this document' using errcode = '42501';
  end if;
  update public.order_documents set status = 'deleting', deleted_by = auth.uid() where id = p_id;
  return v_doc.object_name;
end $fn$;

-- Removal, phase 2: the object is gone; record it (and unlist a client attachment).
create or replace function public.document_finish_delete(p_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $fn$
declare v_doc public.order_documents;
begin
  select d.* into v_doc from public.order_documents d where d.id = p_id for update;
  if not found or v_doc.status <> 'deleting' or v_doc.deleted_by is distinct from auth.uid() or auth.uid() is null then
    raise exception 'documents: no removal in progress' using errcode = 'P0002';
  end if;
  update public.order_documents set status = 'deleted', deleted_at = now() where id = p_id;
  if v_doc.kind = 'client' then
    update public.orders o
       set workflow = jsonb_set(o.workflow, '{clientDocs}',
             coalesce((select jsonb_agg(e) from jsonb_array_elements(o.workflow -> 'clientDocs') e
                        where e ->> 'documentId' is distinct from p_id::text), '[]'::jsonb))
     where o.id = v_doc.order_id and jsonb_typeof(o.workflow -> 'clientDocs') = 'array';
  end if;
end $fn$;

-- Removal, abandoned (storage refused): the document is available again.
create or replace function public.document_abort_delete(p_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $fn$
begin
  update public.order_documents
     set status = 'stored', deleted_by = null
   where id = p_id and status = 'deleting' and deleted_by = auth.uid() and auth.uid() is not null;
  if not found then
    raise exception 'documents: no removal in progress' using errcode = 'P0002';
  end if;
end $fn$;

-- Workflow references to documents, checked on every application write to an
-- order (admins included; RPCs, migrations and operators pass through).
create or replace function public.guard_order_documents()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public, pg_temp
as $fn$
declare
  k      text;
  v_kind text;
  v_new  jsonb;
  v_old  jsonb;
  v_id   text;
  v_doc  public.order_documents;
  v_out  jsonb;
  e      jsonb;
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
  if current_user <> 'authenticated' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if coalesce(new.workflow, '{}'::jsonb) ?| array['screenerDoc', 'examinerDoc', 'commitmentDoc', 'clientDocs'] then
      raise exception 'a new order cannot carry documents; upload them to the order once it exists';
    end if;
    return new;
  end if;

  -- 1. Stage documents: a stored document of this order and stage, rewritten
  --    from the table; frozen once the stage is complete.
  foreach k in array array['screenerDoc', 'examinerDoc', 'commitmentDoc'] loop
    v_kind := case k when 'screenerDoc' then 'screener' when 'examinerDoc' then 'examiner' else 'commitment' end;
    v_new := new.workflow -> k;
    v_old := old.workflow -> k;
    continue when v_new is not distinct from v_old;
    if (old.completed_dates ->> public.document_kind_stage(v_kind)) is not null then
      raise exception 'the % stage is complete: its document cannot be replaced or removed', public.document_kind_stage(v_kind);
    end if;
    continue when v_new is null or v_new = 'null'::jsonb;
    v_id := case when jsonb_typeof(v_new) = 'object' then v_new ->> 'documentId' end;
    if v_id is null or v_id !~ c_uuid then
      raise exception 'workflow.% must reference a stored % document of this order', k, v_kind;
    end if;
    select d.* into v_doc from public.order_documents d
     where d.id = v_id::uuid and d.order_id = new.id and d.kind = v_kind and d.status = 'stored';
    if not found then
      raise exception 'workflow.% must reference a stored % document of this order', k, v_kind;
    end if;
    new.workflow := jsonb_set(new.workflow, array[k], public.document_ref(v_doc));
  end loop;

  -- 2. Client attachments: stored client documents of this order only.
  v_new := new.workflow -> 'clientDocs';
  v_old := old.workflow -> 'clientDocs';
  if v_new is distinct from v_old and v_new is not null and v_new <> 'null'::jsonb then
    if jsonb_typeof(v_new) <> 'array' or jsonb_array_length(v_new) > 50 then
      raise exception 'workflow.clientDocs must be a list of stored client documents of this order';
    end if;
    v_out := '[]'::jsonb;
    for e in select x from jsonb_array_elements(v_new) x loop
      v_id := case when jsonb_typeof(e) = 'object' then e ->> 'documentId' end;
      if v_id is null or v_id !~ c_uuid then
        raise exception 'workflow.clientDocs must be a list of stored client documents of this order';
      end if;
      select d.* into v_doc from public.order_documents d
       where d.id = v_id::uuid and d.order_id = new.id and d.kind = 'client' and d.status = 'stored';
      if not found then
        raise exception 'workflow.clientDocs must be a list of stored client documents of this order';
      end if;
      v_out := v_out || jsonb_build_array(public.document_ref(v_doc));
    end loop;
    new.workflow := jsonb_set(new.workflow, '{clientDocs}', v_out);
  end if;

  -- 3. The documents a stage depends on, before it can be stamped.
  if (old.completed_dates ->> 'examiner') is null and (new.completed_dates ->> 'examiner') is not null then
    v_id := new.workflow -> 'examinerDoc' ->> 'documentId';
    if v_id is null or not exists (select 1 from public.order_documents d
                                     where d.id::text = v_id and d.order_id = new.id
                                       and d.kind = 'examiner' and d.status = 'stored') then
      raise exception 'completing the examiner stage requires its researched document: upload it to this order first';
    end if;
  end if;
  if (old.completed_dates ->> 'typer') is null and (new.completed_dates ->> 'typer') is not null then
    if not exists (select 1 from public.order_documents d
                    where d.order_id = new.id and d.kind = 'title_search' and d.status = 'stored') then
      raise exception 'completing typing requires the Title Search Document: upload it to this order first';
    end if;
  end if;
  return new;
end $fn$;

-- Named to fire after the handoff and payment guards (triggers run in name
-- order), so an illegal move is refused for that reason first.
drop trigger if exists orders_guard_stage_documents on public.orders;
create trigger orders_guard_stage_documents
  before insert or update on public.orders
  for each row execute function public.guard_order_documents();

comment on table public.order_documents is
  'Order documents stored as private Cloud Storage objects (gcp/02_post_migrate.sql section 10). '
  'Written only through the document_* functions; object names are server-generated.';

revoke all on function public.order_due_stage(jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.document_kind_stage(text) from public, anon, authenticated, service_role;
revoke all on function public.document_ref(public.order_documents) from public, anon, authenticated, service_role;
revoke all on function public.document_write_allowed(public.orders, text) from public, anon, authenticated, service_role;
revoke all on function public.document_type_allowed(text, text) from public, anon, authenticated, service_role;
revoke all on function public.document_referenced(jsonb, uuid) from public, anon, authenticated, service_role;
revoke all on function public.guard_order_documents() from public, anon, authenticated, service_role;
revoke all on function public.document_begin_upload(text, text, text, text) from public, anon, authenticated, service_role;
revoke all on function public.document_finish_upload(uuid, bigint, text, text) from public, anon, authenticated, service_role;
revoke all on function public.document_fail_upload(uuid) from public, anon, authenticated, service_role;
revoke all on function public.document_begin_delete(uuid) from public, anon, authenticated, service_role;
revoke all on function public.document_finish_delete(uuid) from public, anon, authenticated, service_role;
revoke all on function public.document_abort_delete(uuid) from public, anon, authenticated, service_role;
-- The guard runs as the writer: the pure helpers it calls.
grant execute on function public.document_kind_stage(text) to authenticated;
grant execute on function public.document_ref(public.order_documents) to authenticated;
-- The API's entry points.
grant execute on function public.document_begin_upload(text, text, text, text) to authenticated;
grant execute on function public.document_finish_upload(uuid, bigint, text, text) to authenticated;
grant execute on function public.document_fail_upload(uuid) to authenticated;
grant execute on function public.document_begin_delete(uuid) to authenticated;
grant execute on function public.document_finish_delete(uuid) to authenticated;
grant execute on function public.document_abort_delete(uuid) to authenticated;

commit;
