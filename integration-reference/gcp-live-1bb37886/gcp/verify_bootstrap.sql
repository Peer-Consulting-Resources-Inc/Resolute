-- =====================================================================
-- Post-bootstrap check (read-only). Run after gcp/bootstrap.sh:
--   psql -v ON_ERROR_STOP=1 -d "$DB_NAME" -f gcp/verify_bootstrap.sql
-- Raises -- a nonzero exit under ON_ERROR_STOP -- if the bootstrap left the
-- temporary storage stub behind, lost an application table or core function,
-- or left any public table without row-level security.
-- =====================================================================
do $$
declare missing text;
begin
  -- 1. The Supabase Storage stub from 01_bootstrap.sql must be gone.
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    raise exception 'storage compatibility schema still present -- 02_post_migrate.sql did not run';
  end if;

  -- 2. The application tables the migrations leave in place.
  select string_agg(t, ', ') into missing
    from unnest(array[
      'client_contacts', 'client_profiles', 'clients', 'fulfillments',
      'notification_outbox', 'notification_preferences', 'notification_types',
      'order_events', 'orders', 'product_prices', 'profiles', 'subscriptions',
      'support_messages', 'vendor_payouts', 'vendors']) t
   where to_regclass('public.' || t) is null;
  if missing is not null then
    raise exception 'missing tables: %', missing;
  end if;

  -- 3. Core functions: the identity shim and the server-side guards.
  select string_agg(f, ', ') into missing
    from unnest(array[
      'auth.uid', 'public.my_role', 'public.guard_order_handoff',
      'public.can_confirm_payments', 'public.intake_create_order',
      'public.next_order_id']) f
   where not exists (select 1 from pg_proc p
                       join pg_namespace n on n.oid = p.pronamespace
                      where n.nspname || '.' || p.proname = f);
  if missing is not null then
    raise exception 'missing functions: %', missing;
  end if;

  -- 4. guard_order_handoff must actually be attached to public.orders.
  if not exists (select 1 from pg_trigger t
                   join pg_proc p on p.oid = t.tgfoid
                  where t.tgrelid = 'public.orders'::regclass
                    and p.proname = 'guard_order_handoff'
                    and not t.tgisinternal) then
    raise exception 'guard_order_handoff trigger is not attached to public.orders';
  end if;

  -- 5. Every public table has RLS on (stricter than 02's policy-bearing check).
  select string_agg(c.relname, ', ') into missing
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;
  if missing is not null then
    raise exception 'RLS disabled on: %', missing;
  end if;
end $$;

-- ── Roles, the UID mapping and the identity resolver ───────────────────────
-- Run as the bootstrap admin: its auth.uid() is NULL without claims; the app
-- login's would raise.
do $$
declare
  bad   text;
  owner oid := (select relowner from pg_class where oid = 'public.profiles'::regclass);
  fn    oid := to_regprocedure('auth.resolve_app_user(text)');
  p     record;
begin
  -- 6. Compatibility roles: NOLOGIN, nothing elevated, members of nothing.
  select string_agg(rolname, ', ') into bad
    from pg_roles
   where rolname in ('anon', 'authenticated', 'service_role')
     and (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication
          or exists (select 1 from pg_auth_members m where m.member = pg_roles.oid));
  if bad is not null then
    raise exception 'compatibility roles too powerful or members of other roles: %', bad;
  end if;

  if fn is null then
    raise exception 'auth.resolve_app_user(text) is missing';
  end if;

  -- 7. App login(s) = LOGIN roles granted `authenticated` (without admin option).
  if not exists (select 1 from pg_auth_members m join pg_roles r on r.oid = m.member
                  where m.roleid = 'authenticated'::regrole and r.rolcanlogin and not m.admin_option) then
    raise exception 'no app login is a member of authenticated';
  end if;
  select string_agg(r.rolname, ', ') into bad
    from pg_auth_members m
    join pg_roles r on r.oid = m.member
   where m.roleid = 'authenticated'::regrole and r.rolcanlogin and not m.admin_option
     and (r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolcreatedb
          or r.rolreplication or r.rolinherit
          or exists (select 1 from pg_auth_members x join pg_roles g on g.oid = x.roleid
                      where x.member = r.oid
                        and (g.rolname not in ('authenticated', 'anon') or x.admin_option))
          or exists (select 1 from pg_class where relowner = r.oid)
          or exists (select 1 from pg_namespace where nspowner = r.oid)
          or exists (select 1 from pg_proc where proowner = r.oid)
          or has_database_privilege(r.oid, current_database(), 'CREATE')
          or has_schema_privilege(r.oid, 'public', 'CREATE')
          or has_schema_privilege(r.oid, 'auth', 'CREATE')
          or not has_function_privilege(r.oid, fn, 'EXECUTE'));
  if bad is not null then
    raise exception 'app login(s) with unsafe attributes, memberships, ownership or grants: %', bad;
  end if;

  -- 8. Nobody but the owner reads the Firebase UID mapping.
  if has_table_privilege('public', 'auth.users', 'SELECT')
     or has_table_privilege('anon', 'auth.users', 'SELECT')
     or has_table_privilege('authenticated', 'auth.users', 'SELECT')
     or has_table_privilege('service_role', 'auth.users', 'SELECT') then
    raise exception 'auth.users is readable by an application role';
  end if;

  -- 9. The resolver: definer, pinned search_path, exact shape, one owner shared
  --    with both tables, no FORCE RLS on either, EXECUTE for the app login only.
  select prosecdef, proconfig, proowner, prolang, pg_get_function_result(oid) as result
    into p from pg_proc where oid = fn;
  if not p.prosecdef
     or p.proconfig is distinct from array['search_path=pg_catalog, pg_temp']
     or p.prolang <> (select oid from pg_language where lanname = 'sql')
     or p.result <> 'TABLE(id uuid, role text, status text)' then
    raise exception 'auth.resolve_app_user has the wrong definition: %', p;
  end if;
  if p.proowner <> owner
     or (select relowner from pg_class where oid = 'auth.users'::regclass) <> owner then
    raise exception 'auth.resolve_app_user, auth.users and public.profiles must share one owner';
  end if;
  if (select relforcerowsecurity from pg_class where oid = 'public.profiles'::regclass)
     or (select relforcerowsecurity from pg_class where oid = 'auth.users'::regclass) then
    raise exception 'FORCE ROW LEVEL SECURITY on profiles / auth.users would hide rows from the resolver''s owner';
  end if;
  if has_function_privilege('public', fn, 'EXECUTE')
     or has_function_privilege('anon', fn, 'EXECUTE')
     or has_function_privilege('authenticated', fn, 'EXECUTE')
     or has_function_privilege('service_role', fn, 'EXECUTE') then
    raise exception 'auth.resolve_app_user is executable beyond the app login';
  end if;
  perform * from auth.resolve_app_user('verify-bootstrap-no-such-uid'); -- validates the body

  -- 10. Operator session without claims keeps the historical NULL.
  if auth.uid() is not null then
    raise exception 'operator session has an identity without claims';
  end if;
end $$;

-- ── Payment / privilege guards (02_post_migrate.sql section 4) ──────────────
do $$
declare
  bad   text;
  owner oid := (select relowner from pg_class where oid = 'public.profiles'::regclass);
  f     record;
  rl    text;
begin
  -- 11. Nothing may trust the session-settable claim role any more.
  select string_agg(p.oid::regprocedure::text, ', ') into bad
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname in ('public', 'auth') and p.prosrc like '%request.jwt.claim.%';
  if bad is not null then
    raise exception 'functions still read request.jwt.claim.*: %', bad;
  end if;

  -- 12. The two replaced guards: definer, owner, pinned path, unchanged grants.
  for f in select p.oid, p.prosecdef, p.proowner, p.proconfig
             from pg_proc p
            where p.oid in ('public.can_confirm_payments()'::regprocedure,
                            'public.profiles_guard_privilege_columns()'::regprocedure) loop
    if not f.prosecdef or f.proowner <> owner
       or f.proconfig is distinct from array['search_path=pg_catalog, pg_temp'] then
      raise exception '% has the wrong definition (definer=%, config=%)', f.oid::regprocedure, f.prosecdef, f.proconfig;
    end if;
  end loop;
  if not has_function_privilege('authenticated', 'public.can_confirm_payments()', 'EXECUTE')
     or has_function_privilege('public', 'public.can_confirm_payments()', 'EXECUTE')
     or has_function_privilege('anon', 'public.can_confirm_payments()', 'EXECUTE') then
    raise exception 'can_confirm_payments() grants changed';
  end if;
  foreach rl in array array['public', 'anon', 'authenticated'] loop
    if has_function_privilege(rl, 'public.profiles_guard_privilege_columns()', 'EXECUTE') then
      raise exception 'profiles_guard_privilege_columns() is executable by %', rl;
    end if;
  end loop;

  -- 13. No untrusted role can create objects in public or auth.
  foreach rl in array array['public', 'anon', 'authenticated', 'service_role'] loop
    if has_schema_privilege(rl, 'public', 'CREATE') or has_schema_privilege(rl, 'auth', 'CREATE') then
      raise exception '% can CREATE in public or auth', rl;
    end if;
  end loop;
end $$;

-- ── SECURITY DEFINER search paths and temporary objects (02 sections 5-6) ───
do $$
declare
  bad   text;
  owner oid := (select relowner from pg_class where oid = 'public.profiles'::regclass);
  r     record;
begin
  -- 14. Every SECURITY DEFINER function -- including any a future migration
  --     adds -- pins a search_path of trusted schemas (pg_catalog, public)
  --     with pg_temp explicitly LAST, so temporary objects can never shadow.
  select string_agg(p.oid::regprocedure::text || ' [' || coalesce(array_to_string(p.proconfig, ';'), 'no search_path') || ']', ', ')
    into bad
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where p.prosecdef
     and n.nspname not in ('pg_catalog', 'information_schema')
     and not exists (
       select 1
         from unnest(p.proconfig) c,
              lateral (select string_to_array(regexp_replace(substr(c, length('search_path=') + 1), '\s', '', 'g'), ',') as path) s
        where c like 'search_path=%'
          and s.path[array_upper(s.path, 1)] = 'pg_temp'
          and s.path[1:array_upper(s.path, 1) - 1] <@ array['pg_catalog', 'public']);
  if bad is not null then
    raise exception 'SECURITY DEFINER functions without a safe search_path (trusted schemas, pg_temp last): %', bad;
  end if;

  -- 15. ...all owned by the migration owner (ownership is what lets them read
  --     past RLS; a change here changes what they can do).
  select string_agg(p.oid::regprocedure::text, ', ') into bad
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where p.prosecdef and n.nspname in ('public', 'auth') and p.proowner <> owner;
  if bad is not null then
    raise exception 'SECURITY DEFINER functions not owned by the migration owner: %', bad;
  end if;

  -- 16. The schemas those paths trust stay closed, and 17. no application or
  --     untrusted role can create temporary objects (TEMP on this database).
  for r in select 'public' as rl
           union all select unnest(array['anon', 'authenticated', 'service_role'])
           union all select m.member::regrole::text
                       from pg_auth_members m join pg_roles l on l.oid = m.member
                      where m.roleid = 'authenticated'::regrole and l.rolcanlogin and not m.admin_option loop
    if has_schema_privilege(r.rl, 'pg_catalog', 'CREATE') or has_schema_privilege(r.rl, 'public', 'CREATE') then
      raise exception '% can CREATE in a schema SECURITY DEFINER functions trust', r.rl;
    end if;
    if has_database_privilege(r.rl, current_database(), 'TEMP') then
      raise exception '% can create temporary objects in this database', r.rl;
    end if;
  end loop;
end $$;

-- ── Account provisioning primitive (02_post_migrate.sql section 7) ──────────
do $$
declare
  owner oid := (select relowner from pg_class where oid = 'public.profiles'::regclass);
  fn    oid := to_regprocedure('auth.provision_app_user(text, text, text, text, text, boolean, boolean, jsonb)');
  p     record;
  r     record;
begin
  -- 18. One definition: SECURITY DEFINER plpgsql, volatile, returns uuid, pinned
  --     search_path, owned by the table owner, no dynamic SQL.
  if fn is null then
    raise exception 'auth.provision_app_user(text, text, text, text, text, boolean, boolean, jsonb) is missing';
  end if;
  if (select count(*) from pg_proc where pronamespace = 'auth'::regnamespace and proname = 'provision_app_user') <> 1 then
    raise exception 'auth.provision_app_user has more than one overload';
  end if;
  select prosecdef, proconfig, proowner, provolatile, prolang, prorettype, prosrc into p from pg_proc where oid = fn;
  if not p.prosecdef
     or p.proconfig is distinct from array['search_path=pg_catalog, pg_temp']
     or p.proowner <> owner
     or p.provolatile <> 'v'
     or p.prorettype <> 'uuid'::regtype
     or p.prolang <> (select oid from pg_language where lanname = 'plpgsql')
     or p.prosrc ~* '\mexecute\M' then
    raise exception 'auth.provision_app_user has the wrong definition (definer=%, config=%)', p.prosecdef, p.proconfig;
  end if;

  -- 19. EXECUTE for authenticated only: not PUBLIC, anon, service_role, nor an
  --     app login as itself (NOINHERIT -- only inside SET ROLE authenticated).
  if not has_function_privilege('authenticated', fn, 'EXECUTE') then
    raise exception 'auth.provision_app_user is not executable by authenticated';
  end if;
  for r in select 'public' as rl
           union all select unnest(array['anon', 'service_role'])
           union all select m.member::regrole::text
                       from pg_auth_members m join pg_roles l on l.oid = m.member
                      where m.roleid = 'authenticated'::regrole and l.rolcanlogin loop
    if has_function_privilege(r.rl, fn, 'EXECUTE') then
      raise exception 'auth.provision_app_user is executable by %', r.rl;
    end if;
  end loop;

  -- 20. A NULL identity -- this operator session, no claims -- is refused, not
  --     trusted. The call fails before it reads or writes anything.
  begin
    perform auth.provision_app_user('verify-bootstrap-probe', 'verify-bootstrap@example.invalid', 'client', '', 'none');
    raise exception 'auth.provision_app_user accepted an operator session without claims';
  exception when insufficient_privilege then null;
  end;
end $$;

-- ── Write paths, activation and role helpers (02 sections 4, 7-9) ──────────
do $$
declare
  bad   text;
  owner oid := (select relowner from pg_class where oid = 'public.profiles'::regclass);
  r     record;
  fn    oid;
  p     record;
begin
  -- 21. Roles that are neither superuser, the owner nor a member of it -- the
  --     application roles, PUBLIC, and anything granted to them -- hold no
  --     TRUNCATE / REFERENCES / TRIGGER on any public table, and on profiles no
  --     INSERT / DELETE and UPDATE of `name` only (authenticated), nothing else.
  for r in select 'public' as rl
           union all select rolname from pg_roles
            where not rolsuper and oid <> owner and not pg_has_role(oid, owner, 'MEMBER')
              and rolname !~ '^pg_' loop
    select string_agg(c.relname, ', ') into bad
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p')
       and (has_table_privilege(r.rl, c.oid, 'TRUNCATE') or has_table_privilege(r.rl, c.oid, 'REFERENCES')
            or has_table_privilege(r.rl, c.oid, 'TRIGGER'));
    if bad is not null then
      raise exception '% holds TRUNCATE / REFERENCES / TRIGGER on: %', r.rl, bad;
    end if;
    if has_table_privilege(r.rl, 'public.profiles', 'INSERT') or has_table_privilege(r.rl, 'public.profiles', 'DELETE')
       or has_table_privilege(r.rl, 'public.profiles', 'UPDATE') then
      raise exception '% can INSERT, DELETE or UPDATE every column of public.profiles', r.rl;
    end if;
    select string_agg(a.attname, ', ') into bad
      from pg_attribute a
     where a.attrelid = 'public.profiles'::regclass and a.attnum > 0 and not a.attisdropped
       and has_column_privilege(r.rl, a.attrelid, a.attnum, 'UPDATE')
       and not (a.attname = 'name' and r.rl = 'authenticated');
    if bad is not null then
      raise exception '% can UPDATE public.profiles columns: %', r.rl, bad;
    end if;
    if has_table_privilege(r.rl, 'auth.users', 'INSERT') or has_table_privilege(r.rl, 'auth.users', 'UPDATE')
       or has_table_privilege(r.rl, 'auth.users', 'DELETE') or has_table_privilege(r.rl, 'auth.users', 'TRUNCATE') then
      raise exception '% can write auth.users', r.rl;
    end if;
  end loop;
  if not has_column_privilege('authenticated', 'public.profiles', 'name', 'UPDATE') then
    raise exception 'authenticated lost UPDATE (name) on public.profiles';
  end if;
  --     ...and the owner's default privileges do not hand them out again.
  select string_agg(x.grantee::regrole::text || '=' || x.privilege_type, ', ') into bad
    from pg_default_acl d, aclexplode(d.defaclacl) x
   where d.defaclnamespace = 'public'::regnamespace and d.defaclobjtype = 'r'
     and x.privilege_type in ('TRUNCATE', 'REFERENCES', 'TRIGGER') and x.grantee <> d.defaclrole;
  if bad is not null then
    raise exception 'default privileges still grant: %', bad;
  end if;

  -- 22. No policy on profiles admits INSERT or DELETE (profiles_admin_write gone).
  select string_agg(polname, ', ') into bad
    from pg_policy where polrelid = 'public.profiles'::regclass and polcmd in ('a', 'd', '*');
  if bad is not null then
    raise exception 'policies on public.profiles admit INSERT / DELETE: %', bad;
  end if;

  -- 23. The lifecycle (INSERT / DELETE / TRUNCATE) and identity guards are
  --     attached and enabled, alongside the privilege guard; invoker functions
  --     with a pinned path, executable by no application role.
  select string_agg(x, ', ') into bad
    from unnest(array['profiles_guard_lifecycle', 'profiles_guard_truncate', 'profiles_guard_identity',
                      'profiles_guard_privileges']) x
   where not exists (select 1 from pg_trigger t where t.tgrelid = 'public.profiles'::regclass
                        and t.tgname = x and t.tgenabled = 'O');
  if bad is not null then
    raise exception 'profiles guard triggers missing or disabled: %', bad;
  end if;
  if (select tgtype & (4 | 8) from pg_trigger where tgrelid = 'public.profiles'::regclass and tgname = 'profiles_guard_lifecycle') <> 12
     or (select tgtype & 32 from pg_trigger where tgrelid = 'public.profiles'::regclass and tgname = 'profiles_guard_truncate') <> 32 then
    raise exception 'profiles lifecycle guards do not cover INSERT, DELETE and TRUNCATE';
  end if;
  for p in select oid, prosecdef, proconfig from pg_proc
            where oid in ('public.profiles_guard_lifecycle()'::regprocedure, 'public.profiles_guard_identity_columns()'::regprocedure) loop
    if p.prosecdef or p.proconfig is distinct from array['search_path=pg_catalog, pg_temp'] then
      raise exception '% must be SECURITY INVOKER with search_path pg_catalog, pg_temp', p.oid::regprocedure;
    end if;
    foreach bad in array array['public', 'anon', 'authenticated', 'service_role'] loop
      if has_function_privilege(bad, p.oid, 'EXECUTE') then
        raise exception '% is executable by %', p.oid::regprocedure, bad;
      end if;
    end loop;
  end loop;

  -- 24. The guard's authorization table: owner-only.
  if to_regclass('auth.profile_privileged_changes') is null
     or (select relowner from pg_class where oid = 'auth.profile_privileged_changes'::regclass) <> owner then
    raise exception 'auth.profile_privileged_changes is missing or not owned by the table owner';
  end if;
  for r in select 'public' as rl
           union all select rolname from pg_roles
            where not rolsuper and oid <> owner and not pg_has_role(oid, owner, 'MEMBER') and rolname !~ '^pg_' loop
    if has_table_privilege(r.rl, 'auth.profile_privileged_changes', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') then
      raise exception '% has privileges on auth.profile_privileged_changes', r.rl;
    end if;
  end loop;

  -- 25. Activation and the shared authority rules: like provisioning (18-20) --
  --     definer (the helper invoker), pinned path, table owner, no dynamic SQL;
  --     activation executable by authenticated only, the helper by nobody.
  fn := to_regprocedure('auth.activate_app_user(uuid)');
  if fn is null or to_regprocedure('auth.account_required_authority(text, text, boolean, boolean, jsonb)') is null then
    raise exception 'auth.activate_app_user(uuid) or auth.account_required_authority(...) is missing';
  end if;
  select prosecdef, proconfig, proowner, prosrc into p from pg_proc where oid = fn;
  if not p.prosecdef or p.proconfig is distinct from array['search_path=pg_catalog, pg_temp']
     or p.proowner <> owner or p.prosrc ~* '\mexecute\M' then
    raise exception 'auth.activate_app_user has the wrong definition';
  end if;
  select prosecdef, proconfig, proowner, prosrc into p from pg_proc
   where oid = 'auth.account_required_authority(text, text, boolean, boolean, jsonb)'::regprocedure;
  if p.prosecdef or p.proconfig is distinct from array['search_path=pg_catalog, pg_temp']
     or p.proowner <> owner or p.prosrc ~* '\mexecute\M' then
    raise exception 'auth.account_required_authority has the wrong definition';
  end if;
  if not has_function_privilege('authenticated', fn, 'EXECUTE') then
    raise exception 'auth.activate_app_user is not executable by authenticated';
  end if;
  for r in select 'public' as rl
           union all select unnest(array['anon', 'service_role'])
           union all select m.member::regrole::text
                       from pg_auth_members m join pg_roles l on l.oid = m.member
                      where m.roleid = 'authenticated'::regrole and l.rolcanlogin loop
    if has_function_privilege(r.rl, fn, 'EXECUTE')
       or has_function_privilege(r.rl, 'auth.account_required_authority(text, text, boolean, boolean, jsonb)', 'EXECUTE') then
      raise exception 'activation or the authority helper is executable by %', r.rl;
    end if;
  end loop;
  if has_function_privilege('authenticated', 'auth.account_required_authority(text, text, boolean, boolean, jsonb)', 'EXECUTE') then
    raise exception 'auth.account_required_authority is executable by authenticated';
  end if;
  begin
    perform auth.activate_app_user('00000000-0000-4000-8000-000000000000');
    raise exception 'auth.activate_app_user accepted an operator session without claims';
  exception when insufficient_privilege then null;
  end;

  -- 26. The role helpers answer only for active accounts (section 9).
  select string_agg(p2.oid::regprocedure::text, ', ') into bad
    from pg_proc p2
   where p2.oid in ('public.is_admin()'::regprocedure, 'public.is_staff()'::regprocedure,
                    'public.is_super_admin()'::regprocedure, 'public.can_work_production()'::regprocedure,
                    'public.my_role()'::regprocedure, 'public.my_client_code()'::regprocedure,
                    'public.can_confirm_payments()'::regprocedure)
     and (p2.prosrc !~ 'p\.status = ''active''' or p2.proconfig is distinct from array['search_path=pg_catalog, pg_temp']
          or not p2.prosecdef or p2.proowner <> owner);
  if bad is not null then
    raise exception 'role helpers not limited to active accounts: %', bad;
  end if;
end $$;

-- ── Order documents (02_post_migrate.sql section 10) ─────────────────────────
do $$
declare
  bad   text;
  owner oid := (select relowner from pg_class where oid = 'public.profiles'::regclass);
  rl    text;
  f     text;
begin
  -- 27. The document table: RLS on, readable by authenticated, writable by no
  --     application role (only the definer functions write it).
  if to_regclass('public.order_documents') is null then
    raise exception 'public.order_documents is missing';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.order_documents'::regclass) then
    raise exception 'RLS disabled on public.order_documents';
  end if;
  foreach rl in array array['public', 'anon', 'authenticated', 'service_role'] loop
    if has_table_privilege(rl, 'public.order_documents', 'INSERT') or has_table_privilege(rl, 'public.order_documents', 'UPDATE')
       or has_table_privilege(rl, 'public.order_documents', 'DELETE') then
      raise exception '% can write public.order_documents directly', rl;
    end if;
    if rl <> 'authenticated' and has_table_privilege(rl, 'public.order_documents', 'SELECT') then
      raise exception '% can read public.order_documents', rl;
    end if;
  end loop;
  if not has_table_privilege('authenticated', 'public.order_documents', 'SELECT') then
    raise exception 'authenticated cannot read public.order_documents';
  end if;
  -- 28. The workflow guard is attached for inserts and updates.
  if not exists (select 1 from pg_trigger t join pg_proc p on p.oid = t.tgfoid
                  where t.tgrelid = 'public.orders'::regclass and p.proname = 'guard_order_documents'
                    and not t.tgisinternal and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4 and (t.tgtype & 16) = 16) then
    raise exception 'guard_order_documents is not attached to public.orders (before insert or update)';
  end if;
  -- 29. Entry points: SECURITY DEFINER, owned by the table owner, executable by
  --     authenticated and no other application role. Helpers: by no one.
  select string_agg(x, ', ') into bad
    from unnest(array['public.document_begin_upload(text,text,text,text)', 'public.document_finish_upload(uuid,bigint,text,text)',
                      'public.document_fail_upload(uuid)', 'public.document_begin_delete(uuid)',
                      'public.document_finish_delete(uuid)', 'public.document_abort_delete(uuid)']) x
   where to_regprocedure(x) is null
      or not (select prosecdef and proowner = owner from pg_proc where oid = to_regprocedure(x))
      or not has_function_privilege('authenticated', to_regprocedure(x), 'EXECUTE')
      or has_function_privilege('anon', to_regprocedure(x), 'EXECUTE')
      or has_function_privilege('service_role', to_regprocedure(x), 'EXECUTE')
      or exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = to_regprocedure(x) and a.grantee = 0);
  if bad is not null then
    raise exception 'document entry points with the wrong definition or grants: %', bad;
  end if;
  foreach f in array array['public.document_write_allowed(public.orders,text)', 'public.document_type_allowed(text,text)',
                           'public.document_referenced(jsonb,uuid)', 'public.order_due_stage(jsonb,jsonb)',
                           'public.guard_order_documents()'] loop
    foreach rl in array array['anon', 'authenticated', 'service_role'] loop
      if has_function_privilege(rl, to_regprocedure(f), 'EXECUTE') then
        raise exception '% is executable by %', f, rl;
      end if;
    end loop;
  end loop;
end $$;

-- ── Messages, activity trail, notifications (02_post_migrate.sql section 11) ─
do $$
declare
  bad   text;
  owner oid := (select relowner from pg_class where oid = 'public.profiles'::regclass);
  rl    text;
  f     text;
begin
  -- 30. Activity is written only by the database: no application role inserts,
  --     updates or deletes an event, and none reads the actor's id or email.
  foreach rl in array array['public', 'anon', 'authenticated', 'service_role'] loop
    if has_table_privilege(rl, 'public.order_events', 'INSERT') or has_table_privilege(rl, 'public.order_events', 'UPDATE')
       or has_table_privilege(rl, 'public.order_events', 'DELETE')
       or has_any_column_privilege(rl, 'public.order_events', 'INSERT') or has_any_column_privilege(rl, 'public.order_events', 'UPDATE') then
      raise exception '% can write public.order_events', rl;
    end if;
    if has_column_privilege(rl, 'public.order_events', 'actor_email', 'SELECT')
       or has_column_privilege(rl, 'public.order_events', 'actor_id', 'SELECT') then
      raise exception '% can read the actor id or email of public.order_events', rl;
    end if;
  end loop;
  if not has_column_privilege('authenticated', 'public.order_events', 'action', 'SELECT') then
    raise exception 'authenticated cannot read public.order_events';
  end if;
  -- 31. Messages: never updated or deleted by an application role; inserted by
  --     authenticated only, and only through the columns a sender chooses.
  foreach rl in array array['public', 'anon', 'authenticated', 'service_role'] loop
    if has_table_privilege(rl, 'public.support_messages', 'UPDATE') or has_table_privilege(rl, 'public.support_messages', 'DELETE')
       or has_any_column_privilege(rl, 'public.support_messages', 'UPDATE') then
      raise exception '% can rewrite or delete public.support_messages', rl;
    end if;
  end loop;
  foreach rl in array array['public', 'anon'] loop
    if has_any_column_privilege(rl, 'public.support_messages', 'INSERT') or has_any_column_privilege(rl, 'public.support_messages', 'SELECT') then
      raise exception '% has access to public.support_messages', rl;
    end if;
  end loop;
  select string_agg(a.attname, ', ') into bad
    from pg_attribute a
   where a.attrelid = 'public.support_messages'::regclass and a.attnum > 0 and not a.attisdropped
     and has_column_privilege('authenticated', a.attrelid, a.attnum, 'INSERT')
     and a.attname not in ('order_id', 'client_code', 'sender', 'visibility', 'body', 'request_id',
                           'attachment_document_id');   -- section 15: an attachment is named by its stored document
  if bad is not null then
    raise exception 'authenticated can set public.support_messages columns: %', bad;
  end if;
  -- 32. Notifications: RLS on, read by authenticated (its own rows, by policy),
  --     written by no application role; the triggers are attached and the
  --     Supabase-era free-text order trigger is gone.
  if not (select relrowsecurity from pg_class where oid = 'public.notifications'::regclass) then
    raise exception 'RLS disabled on public.notifications';
  end if;
  foreach rl in array array['public', 'anon', 'authenticated', 'service_role'] loop
    if has_table_privilege(rl, 'public.notifications', 'INSERT') or has_table_privilege(rl, 'public.notifications', 'UPDATE')
       or has_table_privilege(rl, 'public.notifications', 'DELETE')
       or has_any_column_privilege(rl, 'public.notifications', 'INSERT') or has_any_column_privilege(rl, 'public.notifications', 'UPDATE') then
      raise exception '% can write public.notifications', rl;
    end if;
    if rl <> 'authenticated' and has_table_privilege(rl, 'public.notifications', 'SELECT') then
      raise exception '% can read public.notifications', rl;
    end if;
  end loop;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'notifications'
                   and cmd = 'SELECT' and qual like '%recipient_id = auth.uid()%') then
    raise exception 'public.notifications is not limited to the recipient';
  end if;
  select string_agg(x, ', ') into bad
    from unnest(array['orders:orders_activity_insert', 'orders:orders_activity_update', 'order_documents:order_documents_activity',
                      'order_events:order_events_structured', 'support_messages:support_messages_guard',
                      'support_messages:support_messages_notify']) x
   where not exists (select 1 from pg_trigger t
                      where t.tgrelid = ('public.' || split_part(x, ':', 1))::regclass
                        and t.tgname = split_part(x, ':', 2) and not t.tgisinternal and t.tgenabled <> 'D');
  if bad is not null then
    raise exception 'communication triggers missing or disabled: %', bad;
  end if;
  if exists (select 1 from pg_trigger where tgrelid = 'public.orders'::regclass and tgname = 'orders_log_created') then
    raise exception 'the free-text orders_log_created trigger is still attached';
  end if;
  -- No email on this stack: the email outbox fan-out is not attached.
  if exists (select 1 from pg_trigger where tgname in ('order_event_notify', 'client_message_notify')
               and tgrelid in ('public.order_events'::regclass, 'public.support_messages'::regclass)) then
    raise exception 'the email outbox triggers are attached (nothing sends from notification_outbox here)';
  end if;
  -- 33. A production user reads and notes only the conversations of their own
  --     work: the staff policies key on order_is_my_work(), not is_staff().
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'support_messages'
               and (coalesce(qual, '') like '%is_staff()%' or coalesce(with_check, '') like '%is_staff()%')) then
    raise exception 'a support_messages policy still admits every staff member (is_staff())';
  end if;
  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'support_messages'
        and policyname in ('support_staff_read', 'support_staff_note')
        and coalesce(qual, with_check) like '%order_is_my_work(order_id)%') <> 2 then
    raise exception 'support_staff_read / support_staff_note are not limited to the production user''s own work';
  end if;
  if to_regprocedure('public.order_is_my_work(text)') is null
     or not (select prosecdef and proowner = owner from pg_proc where oid = 'public.order_is_my_work(text)'::regprocedure)
     or has_function_privilege('anon', 'public.order_is_my_work(text)', 'EXECUTE')
     or has_function_privilege('service_role', 'public.order_is_my_work(text)', 'EXECUTE')
     or exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.order_is_my_work(text)'::regprocedure and a.grantee = 0) then
    raise exception 'public.order_is_my_work(text) has the wrong definition or grants';
  end if;
  -- ...the two read-state entry points: definer, owner-owned, executable by
  -- authenticated alone; every other section 11 function by no application role.
  select string_agg(x, ', ') into bad
    from unnest(array['public.notifications_mark_read(bigint[])', 'public.notifications_mark_all_read()']) x
   where to_regprocedure(x) is null
      or not (select prosecdef and proowner = owner from pg_proc where oid = to_regprocedure(x))
      or not has_function_privilege('authenticated', to_regprocedure(x), 'EXECUTE')
      or has_function_privilege('anon', to_regprocedure(x), 'EXECUTE')
      or has_function_privilege('service_role', to_regprocedure(x), 'EXECUTE')
      or exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = to_regprocedure(x) and a.grantee = 0);
  if bad is not null then
    raise exception 'notification entry points with the wrong definition or grants: %', bad;
  end if;
  foreach f in array array['public.guard_support_message()', 'public.order_events_structured()', 'public.activity_actor_name()',
                           'public.activity_stage_label(text)', 'public.activity_record(text,text,text,text,jsonb)',
                           'public.notify_admin_ids()', 'public.notify_client_ids(text)',
                           'public.notify_profiles(uuid[],text,text,text,text,text,text,bigint,uuid)',
                           'public.orders_activity_insert()', 'public.orders_activity_update()',
                           'public.order_documents_activity()', 'public.support_messages_notify()'] loop
    if to_regprocedure(f) is null then
      raise exception '% is missing', f;
    end if;
    foreach rl in array array['anon', 'authenticated', 'service_role'] loop
      if has_function_privilege(rl, to_regprocedure(f), 'EXECUTE') then
        raise exception '% is executable by %', f, rl;
      end if;
    end loop;
  end loop;
end $$;

-- ── Client payments (02_post_migrate.sql section 12) ───────────────────────
do $$
declare
  bad   text;
  owner oid := (select relowner from pg_class where oid = 'public.profiles'::regclass);
  rl    text;
  f     text;
begin
  -- 34. workflow.payment is written only through payment_report / payment_verify:
  --     the write guard runs on insert and update, after the confirmation guard;
  --     its marker table is closed to every application role; the Supabase-era
  --     client_mark_payment() is callable by none of them.
  if not exists (select 1 from pg_trigger t join pg_proc p on p.oid = t.tgfoid
                  where t.tgrelid = 'public.orders'::regclass and t.tgname = 'orders_guard_payment_writes'
                    and p.proname = 'guard_payment_writes' and not t.tgisinternal and t.tgenabled <> 'D'
                    and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4 and (t.tgtype & 16) = 16)
     or 'orders_guard_payment_writes' <= 'orders_guard_payment_confirmation' then
    raise exception 'orders_guard_payment_writes is not attached to public.orders (before insert or update)';
  end if;
  if not exists (select 1 from pg_trigger where tgrelid = 'public.orders'::regclass
                   and tgname = 'orders_guard_payment_confirmation' and tgenabled <> 'D') then
    raise exception 'orders_guard_payment_confirmation is missing or disabled';
  end if;
  if to_regclass('auth.order_payment_writes') is null then
    raise exception 'auth.order_payment_writes is missing';
  end if;
  foreach rl in array array['public', 'anon', 'authenticated', 'service_role'] loop
    if has_table_privilege(rl, 'auth.order_payment_writes', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') then
      raise exception '% has privileges on auth.order_payment_writes', rl;
    end if;
    if to_regprocedure('public.client_mark_payment(text,jsonb)') is not null
       and has_function_privilege(rl, 'public.client_mark_payment(text,jsonb)', 'EXECUTE') then
      raise exception 'public.client_mark_payment(text,jsonb) is executable by %', rl;
    end if;
  end loop;
  -- 35. The entry points: definer, owner-owned, executable by authenticated
  --     alone; the helpers and trigger functions by no application role.
  select string_agg(x, ', ') into bad
    from unnest(array['public.payment_report(text,text,text,uuid)', 'public.payment_verify(text,text,timestamptz,text)']) x
   where to_regprocedure(x) is null
      or not (select prosecdef and proowner = owner from pg_proc where oid = to_regprocedure(x))
      or not has_function_privilege('authenticated', to_regprocedure(x), 'EXECUTE')
      or has_function_privilege('anon', to_regprocedure(x), 'EXECUTE')
      or has_function_privilege('service_role', to_regprocedure(x), 'EXECUTE')
      or exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = to_regprocedure(x) and a.grantee = 0);
  if bad is not null then
    raise exception 'payment entry points with the wrong definition or grants: %', bad;
  end if;
  foreach f in array array['public.guard_payment_writes()', 'public.notify_billing_ids()', 'public.orders_payment_activity()'] loop
    if to_regprocedure(f) is null then
      raise exception '% is missing', f;
    end if;
    foreach rl in array array['anon', 'authenticated', 'service_role'] loop
      if has_function_privilege(rl, to_regprocedure(f), 'EXECUTE') then
        raise exception '% is executable by %', f, rl;
      end if;
    end loop;
  end loop;
  -- 36. Billing stays with billing: the trail's 'billing' events are read by
  --     Admin and the order's client, never by production; a check scan by its
  --     client and the billing owner only; the trail trigger is attached.
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'order_events'
                   and policyname = 'order_events_read' and qual like '%audience <> ''billing''%' and qual like '%is_admin()%') then
    raise exception 'order_events_read lets every staff member read billing events';
  end if;
  -- (section 15: the staff branch excludes message attachments too -- they
  -- follow their message, check 39)
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'order_documents'
                   and policyname = 'order_documents_read'
                   and qual like '%kind <> ALL (ARRAY[''check''::text, ''message''::text])%'
                   and qual like '%can_confirm_payments()%') then
    raise exception 'order_documents_read lets staff read check scans or message attachments';
  end if;
  if not exists (select 1 from pg_trigger where tgrelid = 'public.orders'::regclass
                   and tgname = 'orders_payment_activity' and not tgisinternal and tgenabled <> 'D') then
    raise exception 'orders_payment_activity is missing or disabled';
  end if;
end $$;

-- ── Account administration (02_post_migrate.sql section 13) ────────────────
do $$
declare
  bad   text;
  owner oid := (select relowner from pg_class where oid = 'public.profiles'::regclass);
  rl    text;
  f     text;
begin
  -- 37. Edit, status change and the sign-in UID list: definer, owner-owned,
  --     pinned search path, executable by authenticated alone; the helpers by
  --     no application role. profiles carries its version and keeps it current.
  select string_agg(x, ', ') into bad
    from unnest(array['auth.update_app_user(uuid,timestamptz,text,text,text,boolean,boolean,jsonb)',
                      'auth.set_app_user_status(uuid,boolean,timestamptz)', 'auth.admin_account_uids()']) x
   where to_regprocedure(x) is null
      or not (select prosecdef and proowner = owner and proconfig = array['search_path=pg_catalog, pg_temp']
                from pg_proc where oid = to_regprocedure(x))
      or not has_function_privilege('authenticated', to_regprocedure(x), 'EXECUTE')
      or has_function_privilege('anon', to_regprocedure(x), 'EXECUTE')
      or has_function_privilege('service_role', to_regprocedure(x), 'EXECUTE')
      or exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = to_regprocedure(x) and a.grantee = 0);
  if bad is not null then
    raise exception 'account administration entry points with the wrong definition or grants: %', bad;
  end if;
  foreach f in array array['auth.account_authority_rank(text)', 'auth.account_require(text,text,boolean,boolean)'] loop
    if to_regprocedure(f) is null then
      raise exception '% is missing', f;
    end if;
    foreach rl in array array['anon', 'authenticated', 'service_role'] loop
      if has_function_privilege(rl, to_regprocedure(f), 'EXECUTE') then
        raise exception '% is executable by %', f, rl;
      end if;
    end loop;
  end loop;
  if not exists (select 1 from pg_attribute where attrelid = 'public.profiles'::regclass and attname = 'updated_at' and not attisdropped)
     or not exists (select 1 from pg_trigger where tgrelid = 'public.profiles'::regclass and tgname = 'profiles_touch'
                      and not tgisinternal and tgenabled <> 'D') then
    raise exception 'public.profiles has no maintained updated_at version';
  end if;
  foreach rl in array array['public', 'anon', 'authenticated', 'service_role'] loop
    if has_column_privilege(rl, 'public.profiles', 'updated_at', 'UPDATE') or has_column_privilege(rl, 'public.profiles', 'status', 'UPDATE') then
      raise exception '% may write public.profiles status or version directly', rl;
    end if;
  end loop;
end $$;

-- ── Company information and contacts (02_post_migrate.sql section 14) ──────
do $$
declare
  bad text;
  rl  text;
  t   text;
begin
  -- 38. Production reads no client directory; contacts and profiles: RLS on,
  --     their policies keyed on is_admin() (never is_staff()), no deletes, only
  --     the person-edited columns writable, the guards attached.
  if pg_get_viewdef('public.client_directory'::regclass) like '%is_staff()%'
     or pg_get_viewdef('public.client_directory'::regclass) not like '%is_admin()%' then
    raise exception 'public.client_directory is readable by every staff member';
  end if;
  foreach t in array array['public.client_contacts', 'public.client_profiles'] loop
    if not (select relrowsecurity from pg_class where oid = t::regclass) then
      raise exception 'RLS disabled on %', t;
    end if;
    if exists (select 1 from pg_policies where schemaname || '.' || tablename = t
                 and (coalesce(qual, '') like '%is_staff()%' or coalesce(with_check, '') like '%is_staff()%')) then
      raise exception '% has a policy for every staff member', t;
    end if;
    foreach rl in array array['public', 'anon', 'authenticated', 'service_role'] loop
      if has_table_privilege(rl, t, 'DELETE') or has_table_privilege(rl, t, 'TRUNCATE') or has_table_privilege(rl, t, 'UPDATE')
         or has_table_privilege(rl, t, 'INSERT') then
        raise exception '% has table-wide write or delete on %', rl, t;
      end if;
    end loop;
  end loop;
  select string_agg(a.attname, ', ') into bad
    from pg_attribute a
   where a.attrelid = 'public.client_contacts'::regclass and a.attnum > 0 and not a.attisdropped
     and (has_column_privilege('authenticated', a.attrelid, a.attnum, 'UPDATE') or has_column_privilege('authenticated', a.attrelid, a.attnum, 'INSERT'))
     and a.attname not in ('client_code', 'name', 'email', 'phone', 'title', 'marketing_opt_in', 'archived_at');
  if bad is not null then
    raise exception 'authenticated can set public.client_contacts columns: %', bad;
  end if;
  if has_column_privilege('authenticated', 'public.client_contacts', 'client_code', 'UPDATE')
     or has_column_privilege('authenticated', 'public.client_profiles', 'client_code', 'UPDATE')
     or has_column_privilege('authenticated', 'public.client_profiles', 'updated_by', 'UPDATE')
     or has_column_privilege('authenticated', 'public.client_profiles', 'updated_by', 'INSERT') then
    raise exception 'a contact''s or profile''s company or author is writable';
  end if;
  select string_agg(x, ', ') into bad
    from unnest(array['client_contacts:client_contacts_guard', 'client_profiles:client_profiles_guard']) x
   where not exists (select 1 from pg_trigger g where g.tgrelid = ('public.' || split_part(x, ':', 1))::regclass
                       and g.tgname = split_part(x, ':', 2) and not g.tgisinternal and g.tgenabled <> 'D');
  if bad is not null then
    raise exception 'company / contact guards missing or disabled: %', bad;
  end if;
  foreach t in array array['public.contact_text(text,integer,text)', 'public.guard_client_contact()', 'public.guard_client_profile()'] loop
    foreach rl in array array['anon', 'authenticated', 'service_role'] loop
      if has_function_privilege(rl, to_regprocedure(t), 'EXECUTE') then
        raise exception '% is executable by %', t, rl;
      end if;
    end loop;
  end loop;
end $$;

-- ── Feature parity (02_post_migrate.sql section 15) ────────────────────────
do $$
declare
  bad text;
  t   text;
  rl  text;
  f   text;
begin
  -- 39. Money out, the finance trail and the client registry: RLS on, read
  --     with payouts.view only, no direct writes by any application role.
  foreach t in array array['public.vendors', 'public.vendor_payouts', 'public.subscriptions', 'public.finance_events'] loop
    if not (select relrowsecurity from pg_class where oid = t::regclass) then
      raise exception '% has row level security off', t;
    end if;
  end loop;
  foreach t in array array['public.vendors', 'public.vendor_payouts', 'public.subscriptions', 'public.finance_events', 'public.clients'] loop
    foreach rl in array array['public', 'anon', 'authenticated', 'service_role'] loop
      if has_table_privilege(rl, t, 'INSERT') or has_table_privilege(rl, t, 'UPDATE')
         or has_table_privilege(rl, t, 'DELETE') or has_table_privilege(rl, t, 'TRUNCATE')
         or has_any_column_privilege(rl, t, 'INSERT') or has_any_column_privilege(rl, t, 'UPDATE') then
        raise exception '% can write %', rl, t;
      end if;
    end loop;
  end loop;
  select string_agg(tablename || ':' || policyname, ', ') into bad
    from pg_policies
   where schemaname = 'public' and tablename in ('vendors', 'vendor_payouts', 'subscriptions', 'finance_events')
     and (cmd <> 'SELECT' or qual is distinct from 'holds_capability(''payouts.view''::text)');
  if bad is not null then
    raise exception 'money-out policies other than a payouts.view read: %', bad;
  end if;
  if exists (select 1 from pg_views where schemaname = 'public' and viewname = 'client_terms' and definition like '%is_staff%')
     or has_table_privilege('anon', 'public.client_terms', 'SELECT') then
    raise exception 'public.client_terms is readable beyond Admin and the client itself';
  end if;

  -- 40. Entry points (definer, fixed search_path, authenticated only) and
  --     internals (no application role).
  foreach f in array array['public.billing_set_terms(text,text,timestamptz)', 'public.payment_report_statement(text,text,text,uuid)',
                           'public.payment_verify_statement(text,text,jsonb,text)', 'public.payment_verify(text,text,timestamptz,text)',
                           'public.payout_set(text,text,numeric,timestamptz)', 'public.payout_mark_paid(text,text,timestamptz)',
                           'public.vendor_set_cycle(text,text,timestamptz)', 'public.subscription_mark_paid(text,timestamptz)'] loop
    if to_regprocedure(f) is null then
      raise exception '% is missing', f;
    end if;
    if not exists (select 1 from pg_proc p where p.oid = to_regprocedure(f) and p.prosecdef
                     and p.proconfig @> array['search_path=pg_catalog, public, pg_temp']) then
      raise exception '% is not a definer with a fixed search_path', f;
    end if;
    if not has_function_privilege('authenticated', to_regprocedure(f), 'EXECUTE')
       or has_function_privilege('anon', to_regprocedure(f), 'EXECUTE')
       or has_function_privilege('service_role', to_regprocedure(f), 'EXECUTE')
       or exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = to_regprocedure(f) and a.grantee = 0) then
      raise exception '% has the wrong grants', f;
    end if;
  end loop;
  -- payout_json formats a row the caller already read under RLS: an invoker the API calls.
  if to_regprocedure('public.payout_json(public.vendor_payouts)') is null
     or exists (select 1 from pg_proc p where p.oid = to_regprocedure('public.payout_json(public.vendor_payouts)') and p.prosecdef)
     or not has_function_privilege('authenticated', to_regprocedure('public.payout_json(public.vendor_payouts)'), 'EXECUTE')
     or has_function_privilege('anon', to_regprocedure('public.payout_json(public.vendor_payouts)'), 'EXECUTE') then
    raise exception 'payout_json must be an invoker that authenticated (only) may call';
  end if;
  foreach f in array array['public.finance_record(text,text,text,jsonb)', 'public.payout_mirror(public.vendor_payouts)',
                           'public.email_enqueue(text,uuid,text,jsonb,text,uuid)', 'public.email_order_payload(text,text,text,timestamptz)',
                           'public.notifications_email()', 'public.order_events_email()', 'public.guard_payout_writes()',
                           'public.support_messages_link_attachment()', 'public.guard_notification_preference()'] loop
    if to_regprocedure(f) is null then
      raise exception '% is missing', f;
    end if;
    foreach rl in array array['anon', 'authenticated', 'service_role'] loop
      if has_function_privilege(rl, to_regprocedure(f), 'EXECUTE') then
        raise exception '% is executable by %', f, rl;
      end if;
    end loop;
  end loop;

  -- 41. The guards and the email fan-out are attached and enabled.
  select string_agg(x, ', ') into bad
    from unnest(array['orders:orders_guard_payout_writes', 'support_messages:support_messages_link_attachment',
                      'notification_preferences:notification_preferences_guard', 'notifications:notifications_email',
                      'order_events:order_events_email', 'vendors:vendors_touch', 'subscriptions:subscriptions_touch',
                      'vendor_payouts:vendor_payouts_guard_paid', 'subscriptions:subscriptions_guard_paid']) x
   where not exists (select 1 from pg_trigger g where g.tgrelid = ('public.' || split_part(x, ':', 1))::regclass
                       and g.tgname = split_part(x, ':', 2) and not g.tgisinternal and g.tgenabled <> 'D');
  if bad is not null then
    raise exception 'section 15 guards missing or disabled: %', bad;
  end if;

  -- 42. Notification preferences: a person sets only the mode of their own
  --     rows; the outbox is no application role's, and the drain is the app
  --     login's alone (the one login that resolves identities).
  foreach rl in array array['public', 'anon'] loop
    if has_any_column_privilege(rl, 'public.notification_preferences', 'SELECT')
       or has_any_column_privilege(rl, 'public.notification_preferences', 'INSERT') then
      raise exception '% has access to public.notification_preferences', rl;
    end if;
  end loop;
  select string_agg(a.attname || ':' || priv, ', ') into bad
    from pg_attribute a, unnest(array['INSERT', 'UPDATE']) priv
   where a.attrelid = 'public.notification_preferences'::regclass and a.attnum > 0 and not a.attisdropped
     and has_column_privilege('authenticated', a.attrelid, a.attnum, priv)
     and not (priv = 'INSERT' and a.attname in ('type_key', 'mode'))
     and not (priv = 'UPDATE' and a.attname = 'mode');
  if bad is not null then
    raise exception 'authenticated can set public.notification_preferences columns: %', bad;
  end if;
  foreach rl in array array['public', 'anon', 'authenticated', 'service_role'] loop
    if has_any_column_privilege(rl, 'public.notification_outbox', 'SELECT')
       or has_any_column_privilege(rl, 'public.notification_outbox', 'INSERT')
       or has_any_column_privilege(rl, 'public.notification_outbox', 'UPDATE') then
      raise exception '% has access to public.notification_outbox', rl;
    end if;
  end loop;
  foreach f in array array['public.claim_notifications(text,integer)', 'public.mark_notification_sent(bigint)',
                           'public.mark_notification_failed(bigint,text)'] loop
    if has_function_privilege('authenticated', to_regprocedure(f), 'EXECUTE')
       or has_function_privilege('anon', to_regprocedure(f), 'EXECUTE')
       or has_function_privilege('service_role', to_regprocedure(f), 'EXECUTE')
       or exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = to_regprocedure(f) and a.grantee = 0) then
      raise exception '% is executable by an application role', f;
    end if;
    if (select count(*) from pg_roles r
         where r.rolcanlogin and has_function_privilege(r.oid, to_regprocedure(f), 'EXECUTE')
           and not r.rolsuper and not r.rolcreaterole) <> 1
       or not exists (select 1 from pg_roles r
                       where r.rolcanlogin and not r.rolsuper and not r.rolcreaterole
                         and has_function_privilege(r.oid, to_regprocedure(f), 'EXECUTE')
                         and has_function_privilege(r.oid, 'auth.resolve_app_user(text)', 'EXECUTE')) then
      raise exception '% is not executable by exactly the app login', f;
    end if;
  end loop;
end $$;

select 'verify_bootstrap: ok' as result;
