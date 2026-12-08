-- 校园团队版的永久删除：前台 RPC 先写待清理路径，再级联删除数据库记录。
-- 物理文件只能由 Storage API 删除。此 worker 复用旧版 Vault 中的 service_role_key，密钥不下发前端。
-- 前置：Supabase Storage、pg_net、pg_cron 与 Vault 可用；Vault 中已存在 service_role_key。

begin;

create extension if not exists pg_net;

create or replace function public.campus_admin_hard_delete_checkin(p_checkin_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_paths integer;
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  if not exists (select 1 from public.campus_checkins c where c.id = p_checkin_id) then
    raise exception 'checkin_not_found';
  end if;
  insert into public.campus_photo_purge_queue(bucket_id, object_path)
  select 'campus-checkins', x.path
    from public.campus_checkin_photos p
    cross join lateral (values (p.path), (p.thumb_path)) as x(path)
   where p.checkin_id = p_checkin_id and x.path is not null
  on conflict (bucket_id, object_path) do nothing;
  get diagnostics v_paths = row_count;
  delete from public.campus_checkins where id = p_checkin_id;
  return jsonb_build_object('status', 'database_deleted', 'queued_objects', v_paths);
end $$;

create or replace function public.campus_admin_hard_delete_task(p_task_plan_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_paths integer;
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  if not exists (select 1 from public.campus_task_plans p where p.id = p_task_plan_id) then
    raise exception 'task_plan_not_found';
  end if;
  insert into public.campus_photo_purge_queue(bucket_id, object_path)
  select 'campus-checkins', x.path
    from public.campus_checkins c
    join public.campus_task_items ti on ti.id = c.task_item_id
    join public.campus_checkin_photos p on p.checkin_id = c.id
    cross join lateral (values (p.path), (p.thumb_path)) as x(path)
   where ti.task_plan_id = p_task_plan_id and x.path is not null
  on conflict (bucket_id, object_path) do nothing;
  get diagnostics v_paths = row_count;
  delete from public.campus_task_plans where id = p_task_plan_id;
  return jsonb_build_object('status', 'database_deleted', 'queued_objects', v_paths);
end $$;

create or replace function public.campus_admin_hard_delete_team(p_team_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_paths integer;
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  if not exists (select 1 from public.campus_teams t where t.id = p_team_id and t.hidden) then
    raise exception 'team_must_be_hidden_first';
  end if;
  insert into public.campus_photo_purge_queue(bucket_id, object_path)
  select 'campus-checkins', x.path
    from public.campus_checkins c
    join public.campus_checkin_photos p on p.checkin_id = c.id
    cross join lateral (values (p.path), (p.thumb_path)) as x(path)
   where c.team_id = p_team_id and x.path is not null
  on conflict (bucket_id, object_path) do nothing;
  get diagnostics v_paths = row_count;
  delete from public.campus_invite_codes where team_id = p_team_id;
  delete from public.campus_teams where id = p_team_id;
  return jsonb_build_object('status', 'database_deleted', 'queued_objects', v_paths);
end $$;

-- Processes prior HTTP responses and sends the next batch. A queued request is not reported as physically deleted
-- until Storage responds successfully (or says the object was already absent).
create or replace function public.campus_process_photo_purge_queue(p_limit integer default 100) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_key text;
  v_base text := 'https://mtkuieogemgpdvacphhs.supabase.co';
  r record;
  v_request_id bigint;
  v_completed integer := 0;
  v_retry integer := 0;
  v_sent integer := 0;
  v_stuck integer := 0;
begin
  select decrypted_secret into v_key
    from vault.decrypted_secrets where name = 'service_role_key' limit 1;
  if v_key is null or v_key = '' then raise exception 'missing_service_role_key_in_vault'; end if;

  for r in
    select q.id, h.status_code, h.error_msg, h.timed_out, h.content
      from public.campus_photo_purge_queue q
      join net._http_response h on h.id = q.request_id
     where q.processed_at is null and q.request_id is not null
     for update of q skip locked
  loop
    if r.status_code between 200 and 299 or r.status_code = 404 then
      update public.campus_photo_purge_queue
         set processed_at = now(), request_id = null, last_error = null
       where id = r.id;
      v_completed := v_completed + 1;
    else
      update public.campus_photo_purge_queue
         set request_id = null,
             last_error = left(coalesce(r.error_msg, 'HTTP ' || coalesce(r.status_code::text, 'timeout') || ': ' || coalesce(r.content, '')), 500)
       where id = r.id;
      v_retry := v_retry + 1;
    end if;
  end loop;

  for r in
    select id, bucket_id, object_path, attempts
      from public.campus_photo_purge_queue
     where processed_at is null and request_id is null and attempts < 10
     order by queued_at
     for update skip locked
     limit greatest(1, least(coalesce(p_limit, 100), 500))
  loop
    v_request_id := net.http_delete(
      v_base || '/storage/v1/object/' || r.bucket_id || '/' || r.object_path,
      '{}'::jsonb,
      jsonb_build_object('Authorization', 'Bearer ' || v_key, 'apikey', v_key)
    );
    update public.campus_photo_purge_queue
       set request_id = v_request_id, attempts = attempts + 1, last_error = null
     where id = r.id;
    v_sent := v_sent + 1;
  end loop;

  select count(*)::integer into v_stuck
    from public.campus_photo_purge_queue
   where processed_at is null and request_id is null and attempts >= 10;
  return jsonb_build_object('storage_confirmed_deleted', v_completed,
                            'retried_after_error', v_retry,
                            'requests_sent', v_sent,
                            'needs_manual_review', v_stuck);
end $$;

revoke all on function public.campus_admin_hard_delete_checkin(uuid) from public, anon;
revoke all on function public.campus_admin_hard_delete_task(uuid) from public, anon;
revoke all on function public.campus_admin_hard_delete_team(uuid) from public, anon;
revoke all on function public.campus_process_photo_purge_queue(integer) from public, anon, authenticated;
grant execute on function public.campus_admin_hard_delete_checkin(uuid) to authenticated;
grant execute on function public.campus_admin_hard_delete_task(uuid) to authenticated;
grant execute on function public.campus_admin_hard_delete_team(uuid) to authenticated;

-- Only SQL Editor / postgres cron can use the Vault-backed worker.
do $$
begin
  if exists (select 1 from cron.job where jobname = 'campus_photo_purge') then
    perform cron.unschedule('campus_photo_purge');
  end if;
end $$;

select cron.schedule(
  'campus_photo_purge',
  '*/5 * * * *',
  $$select public.campus_process_photo_purge_queue(100);$$
);

commit;
