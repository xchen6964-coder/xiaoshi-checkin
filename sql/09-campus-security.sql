-- 校园团队版：业务函数、显式授权与按团队/班级隔离的数据权限。
-- 前置：08-campus-schema.sql；Supabase/PostgREST 已提供 anon、authenticated 角色。

begin;

-- ---------- JWT 与权限助手 ----------
create or replace function public.campus_jwt_uid() returns text
language plpgsql stable
as $$
declare raw text;
begin
  raw := current_setting('request.jwt.claims', true);
  if raw is null or raw = '' then return null; end if;
  return raw::jsonb ->> 'sub';
exception when others then return null;
end $$;

create or replace function public.campus_my_profile_id() returns uuid
language sql stable security definer set search_path = public, pg_temp
as $$
  select p.id from public.campus_profiles p
   where p.auth_uid = public.campus_jwt_uid() and p.active
   limit 1
$$;

create or replace function public.campus_is_system_admin() returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.campus_system_admins a
     where a.auth_uid = public.campus_jwt_uid()
  )
$$;

create or replace function public.campus_has_team_role(p_team_id uuid, p_roles campus_member_role[])
returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select exists (
    select 1
      from public.campus_team_members m
      join public.campus_teams t on t.id = m.team_id
     where m.team_id = p_team_id
       and m.profile_id = public.campus_my_profile_id()
       and m.active
       and not t.hidden
       and m.role = any(p_roles)
  )
$$;

create or replace function public.campus_can_read_team(p_team_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select public.campus_is_system_admin()
      or public.campus_has_team_role(p_team_id, array['student','teacher','team_leader']::campus_member_role[])
$$;

create or replace function public.campus_can_manage_team(p_team_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select public.campus_is_system_admin()
      or public.campus_has_team_role(p_team_id, array['teacher','team_leader']::campus_member_role[])
$$;

create or replace function public.campus_can_read_profile(p_profile_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select p_profile_id = public.campus_my_profile_id()
      or public.campus_is_system_admin()
      or exists (
        select 1
          from public.campus_team_members mine
          join public.campus_team_members other on other.team_id = mine.team_id
          join public.campus_teams t on t.id = mine.team_id
         where mine.profile_id = public.campus_my_profile_id()
           and other.profile_id = p_profile_id
           and mine.active and other.active and not t.hidden
      )
$$;

create or replace function public.campus_can_read_class(p_class_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select public.campus_is_system_admin()
      or exists (
        select 1 from public.campus_classes c
         where c.id = p_class_id and c.active and public.campus_can_read_team(c.team_id)
      )
$$;

create or replace function public.campus_profile_assigned_to_plan(p_task_plan_id uuid, p_profile_id uuid)
returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select exists (
    select 1
      from public.campus_task_plans p
      join public.campus_team_members m on m.team_id = p.team_id
     where p.id = p_task_plan_id
       and p_profile_id = m.profile_id
       and m.active and m.role = 'student'
       and not (select t.hidden from public.campus_teams t where t.id = p.team_id)
       and (
         p.scope = 'team'
         or (p.scope = 'class' and exists (
           select 1 from public.campus_class_members cm
            where cm.class_id = p.class_id and cm.profile_id = p_profile_id and cm.active
         ))
         or (p.scope = 'selected_students' and exists (
           select 1 from public.campus_task_recipients r
            where r.task_plan_id = p.id and r.profile_id = p_profile_id
         ))
       )
  )
$$;

create or replace function public.campus_can_read_task_plan(p_task_plan_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select public.campus_is_system_admin()
      or exists (
        select 1 from public.campus_task_plans p
         where p.id = p_task_plan_id
           and (
             public.campus_can_manage_team(p.team_id)
             or (p.state <> 'hidden'
                 and public.campus_profile_assigned_to_plan(p.id, public.campus_my_profile_id()))
           )
      )
$$;

create or replace function public.campus_can_read_checkin(p_checkin_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select public.campus_is_system_admin()
      or exists (
        select 1 from public.campus_checkins c
         where c.id = p_checkin_id and public.campus_can_read_team(c.team_id)
      )
$$;

create or replace function public.campus_new_code(p_table text) returns text
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_code text; v_attempt integer := 0;
begin
  loop
    -- UUID v4 由 PostgreSQL 的安全随机源生成；去掉分隔符后保留 128 bit 熵。
    v_code := upper(replace(gen_random_uuid()::text, '-', ''));
    v_attempt := v_attempt + 1;
    if p_table = 'invite' then
      exit when not exists (select 1 from public.campus_invite_codes where code = v_code);
    elsif p_table = 'team' then
      exit when not exists (select 1 from public.campus_teams where team_code = v_code);
    elsif p_table = 'class' then
      exit when not exists (select 1 from public.campus_classes where class_code = v_code);
    else
      raise exception 'invalid_code_kind';
    end if;
    if v_attempt > 50 then raise exception 'code_generation_failed'; end if;
  end loop;
  return v_code;
end $$;

-- ---------- 邀请码中心 ----------
create or replace function public.campus_issue_invite(
  p_type text,
  p_max_uses integer,
  p_team_id uuid default null,
  p_expires_at timestamptz default null
) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_type campus_invite_type; v_code text; v_id uuid;
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  if p_max_uses is null or p_max_uses < 1 then raise exception 'invalid_max_uses'; end if;
  begin v_type := p_type::campus_invite_type;
  exception when others then raise exception 'invalid_invite_type'; end;
  if (v_type = 'teacher' and p_team_id is null)
     or (v_type <> 'teacher' and p_team_id is not null) then
    raise exception 'invite_scope_invalid';
  end if;
  if p_team_id is not null and not exists (
    select 1 from public.campus_teams t where t.id = p_team_id and not t.hidden
  ) then raise exception 'team_not_found'; end if;
  if p_expires_at is not null and p_expires_at <= now() then raise exception 'expiry_in_past'; end if;

  v_code := public.campus_new_code('invite');
  insert into public.campus_invite_codes(code, invite_type, team_id, max_uses, expires_at, created_by)
  values (v_code, v_type, p_team_id, p_max_uses, p_expires_at, public.campus_jwt_uid())
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'code', v_code, 'type', v_type, 'team_id', p_team_id,
                            'max_uses', p_max_uses, 'used_count', 0, 'expires_at', p_expires_at);
end $$;

create or replace function public.campus_revoke_invite(p_invite_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  update public.campus_invite_codes set revoked_at = coalesce(revoked_at, now()) where id = p_invite_id;
  if not found then raise exception 'invite_not_found'; end if;
  return jsonb_build_object('status', 'revoked');
end $$;

create or replace function public.campus_record_invite_failure(p_uid text) returns timestamptz
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_locked timestamptz;
begin
  insert into public.campus_invite_attempts(auth_uid, window_started_at, failed_count, locked_until)
  values (p_uid, now(), 1, null)
  on conflict (auth_uid) do update set
    window_started_at = case
      when campus_invite_attempts.window_started_at <= now() - interval '15 minutes' then now()
      else campus_invite_attempts.window_started_at end,
    failed_count = case
      when campus_invite_attempts.window_started_at <= now() - interval '15 minutes' then 1
      else campus_invite_attempts.failed_count + 1 end,
    locked_until = case
      when (case
        when campus_invite_attempts.window_started_at <= now() - interval '15 minutes' then 1
        else campus_invite_attempts.failed_count + 1 end) >= 5 then now() + interval '15 minutes'
      else campus_invite_attempts.locked_until end
  returning locked_until into v_locked;
  return v_locked;
end $$;

-- 成功创建身份/绑定教师团队后才增加 used_count；邀请码行锁保证并发注册也不会超过上限。
create or replace function public.campus_register_with_invite(p_code text, p_full_name text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_uid text := public.campus_jwt_uid();
  v_inv public.campus_invite_codes%rowtype;
  v_profile public.campus_profiles%rowtype;
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_name text := btrim(coalesce(p_full_name, ''));
  v_new boolean := false;
  v_locked_until timestamptz;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  if char_length(v_name) < 1 or char_length(v_name) > 80 then raise exception 'name_invalid'; end if;
  select a.locked_until into v_locked_until
    from public.campus_invite_attempts a where a.auth_uid = v_uid for update;
  if v_locked_until > now() then
    return jsonb_build_object('error', 'invite_rate_limited', 'retry_after', v_locked_until);
  end if;
  select * into v_inv from public.campus_invite_codes where code = v_code for update;
  if v_inv.id is null or v_inv.revoked_at is not null
     or (v_inv.expires_at is not null and v_inv.expires_at <= now())
     or v_inv.used_count >= v_inv.max_uses then
    v_locked_until := public.campus_record_invite_failure(v_uid);
    return jsonb_build_object('error', case when v_locked_until > now() then 'invite_rate_limited' else 'invite_invalid' end,
                              'retry_after', v_locked_until);
  end if;

  select * into v_profile from public.campus_profiles where auth_uid = v_uid for update;
  if v_profile.id is null then
    insert into public.campus_profiles(auth_uid, display_name, account_type)
    values (v_uid, v_name, v_inv.invite_type::text::campus_account_type)
    returning * into v_profile;
    v_new := true;
  elsif v_profile.account_type::text <> v_inv.invite_type::text then
    raise exception 'account_role_mismatch';
  elsif v_inv.invite_type <> 'teacher' then
    raise exception 'already_registered';
  end if;

  if v_inv.invite_type = 'teacher' then
    if not exists (select 1 from public.campus_teams t where t.id = v_inv.team_id and not t.hidden) then
      raise exception 'team_not_found';
    end if;
    if exists (select 1 from public.campus_team_members m
                where m.profile_id = v_profile.id and m.team_id = v_inv.team_id and m.active) then
      raise exception 'already_in_team';
    end if;
    insert into public.campus_team_members(team_id, profile_id, role)
    values (v_inv.team_id, v_profile.id, 'teacher');
  end if;

  update public.campus_invite_codes set used_count = used_count + 1 where id = v_inv.id;
  delete from public.campus_invite_attempts where auth_uid = v_uid;
  return jsonb_build_object('profile_id', v_profile.id, 'account_type', v_profile.account_type,
                            'team_id', case when v_inv.invite_type = 'teacher' then v_inv.team_id else null end,
                            'created_profile', v_new, 'used_count', v_inv.used_count + 1);
end $$;

-- ---------- 校园团队与班级 ----------
create or replace function public.campus_lookup_team_code(p_code text)
returns table(team_id uuid, team_name text, team_code text)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
begin
  if public.campus_my_profile_id() is null then raise exception 'not_registered'; end if;
  if not exists (select 1 from public.campus_profiles p
                 where p.id = public.campus_my_profile_id() and p.account_type = 'student' and p.active) then
    raise exception 'student_only';
  end if;
  return query
    select t.id, t.name, t.team_code
      from public.campus_teams t
     where t.team_code = upper(btrim(coalesce(p_code, '')))
       and not t.hidden;
end $$;

create or replace function public.campus_join_team(p_code text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_profile uuid := public.campus_my_profile_id(); v_team public.campus_teams%rowtype;
begin
  if v_profile is null then raise exception 'not_registered'; end if;
  if not exists (select 1 from public.campus_profiles p where p.id = v_profile and p.account_type = 'student' and p.active) then
    raise exception 'student_only';
  end if;
  perform 1 from public.campus_profiles where id = v_profile for update;
  select * into v_team from public.campus_teams
   where team_code = upper(btrim(coalesce(p_code, ''))) and not hidden;
  if v_team.id is null then raise exception 'team_code_invalid'; end if;
  if exists (select 1 from public.campus_team_members m where m.profile_id = v_profile and m.role = 'student' and m.active) then
    raise exception 'already_in_team';
  end if;
  insert into public.campus_team_members(team_id, profile_id, role)
  values (v_team.id, v_profile, 'student');
  return jsonb_build_object('team_id', v_team.id, 'team_name', v_team.name, 'team_code', v_team.team_code);
end $$;

create or replace function public.campus_create_team(p_name text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_profile uuid := public.campus_my_profile_id(); v_team_id uuid; v_code text; v_name text := btrim(coalesce(p_name, ''));
begin
  if v_profile is null then raise exception 'not_registered'; end if;
  if not exists (select 1 from public.campus_profiles p where p.id = v_profile and p.account_type = 'team_leader' and p.active) then
    raise exception 'team_leader_only';
  end if;
  if char_length(v_name) < 1 or char_length(v_name) > 80 then raise exception 'team_name_invalid'; end if;
  perform 1 from public.campus_profiles where id = v_profile for update;
  if exists (select 1 from public.campus_team_members m where m.profile_id = v_profile and m.role = 'team_leader' and m.active) then
    raise exception 'active_team_limit_reached';
  end if;
  v_code := public.campus_new_code('team');
  insert into public.campus_teams(name, team_code, leader_profile_id)
  values (v_name, v_code, v_profile) returning id into v_team_id;
  insert into public.campus_team_members(team_id, profile_id, role)
  values (v_team_id, v_profile, 'team_leader');
  return jsonb_build_object('team_id', v_team_id, 'team_code', v_code, 'name', v_name);
end $$;

create or replace function public.campus_hide_team(p_team_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
begin
  if not public.campus_has_team_role(p_team_id, array['team_leader']::campus_member_role[]) then
    raise exception 'team_leader_required';
  end if;
  update public.campus_teams set hidden = true, hidden_at = coalesce(hidden_at, now()), updated_at = now()
   where id = p_team_id and not hidden;
  if not found then raise exception 'team_not_found'; end if;
  update public.campus_team_members set active = false, left_at = coalesce(left_at, now()) where team_id = p_team_id and active;
  update public.campus_classes set active = false, updated_at = now() where team_id = p_team_id and active;
  update public.campus_class_members cm set active = false, left_at = coalesce(left_at, now())
    from public.campus_classes c where cm.class_id = c.id and c.team_id = p_team_id and cm.active;
  update public.campus_task_plans set state = 'ended', ended_at = coalesce(ended_at, now()), updated_at = now()
   where team_id = p_team_id and state = 'active';
  return jsonb_build_object('status', 'hidden', 'team_id', p_team_id);
end $$;

create or replace function public.campus_create_class(p_team_id uuid, p_name text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_name text := btrim(coalesce(p_name, '')); v_code text; v_id uuid; v_profile uuid := public.campus_my_profile_id();
begin
  if not public.campus_can_manage_team(p_team_id) then raise exception 'team_manager_required'; end if;
  if char_length(v_name) < 1 or char_length(v_name) > 80 then raise exception 'class_name_invalid'; end if;
  v_code := public.campus_new_code('class');
  insert into public.campus_classes(team_id, name, class_code, created_by)
  values (p_team_id, v_name, v_code, v_profile) returning id into v_id;
  return jsonb_build_object('class_id', v_id, 'class_code', v_code, 'name', v_name, 'team_id', p_team_id);
end $$;

create or replace function public.campus_lookup_class_code(p_code text)
returns table(class_id uuid, class_name text, class_code text, team_id uuid)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare v_profile uuid := public.campus_my_profile_id();
begin
  if v_profile is null or not exists (select 1 from public.campus_profiles p where p.id = v_profile and p.account_type = 'student' and p.active) then
    raise exception 'student_only';
  end if;
  return query
    select c.id, c.name, c.class_code, c.team_id
      from public.campus_classes c
      join public.campus_team_members m on m.team_id = c.team_id and m.profile_id = v_profile
     where c.class_code = upper(btrim(coalesce(p_code, '')))
       and c.active and not m.active = false and m.role = 'student'
       and exists (select 1 from public.campus_teams t where t.id = c.team_id and not t.hidden);
end $$;

create or replace function public.campus_join_class(p_code text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_profile uuid := public.campus_my_profile_id(); v_class public.campus_classes%rowtype;
begin
  if v_profile is null or not exists (select 1 from public.campus_profiles p where p.id = v_profile and p.account_type = 'student' and p.active) then
    raise exception 'student_only';
  end if;
  perform 1 from public.campus_profiles where id = v_profile for update;
  select c.* into v_class
    from public.campus_classes c
    join public.campus_team_members tm on tm.team_id = c.team_id and tm.profile_id = v_profile
   where c.class_code = upper(btrim(coalesce(p_code, '')))
     and c.active and tm.active and tm.role = 'student'
     and exists (select 1 from public.campus_teams t where t.id = c.team_id and not t.hidden);
  if v_class.id is null then raise exception 'class_code_invalid'; end if;
  if exists (select 1 from public.campus_class_members cm where cm.class_id = v_class.id and cm.profile_id = v_profile and cm.active) then
    return jsonb_build_object('class_id', v_class.id, 'team_id', v_class.team_id, 'status', 'already_joined');
  end if;
  update public.campus_class_members set active = false, left_at = coalesce(left_at, now())
   where profile_id = v_profile and active;
  insert into public.campus_class_members(class_id, profile_id, active, joined_at, left_at)
  values (v_class.id, v_profile, true, now(), null)
  on conflict (class_id, profile_id) do update set active = true, joined_at = now(), left_at = null;
  return jsonb_build_object('class_id', v_class.id, 'team_id', v_class.team_id, 'status', 'joined');
end $$;

-- ---------- 任务及批量子项 ----------
create or replace function public.campus_save_task_plan(
  p_plan_id uuid,
  p_team_id uuid,
  p_title text,
  p_scope text,
  p_class_id uuid,
  p_starts_on date,
  p_student_ids uuid[],
  p_items jsonb
) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_scope campus_task_scope;
  v_plan_id uuid := p_plan_id;
  v_profile uuid := public.campus_my_profile_id();
  v_name text := btrim(coalesce(p_title, ''));
  v_item jsonb;
  v_item_id uuid;
  v_weekdays smallint[];
  v_keep uuid[] := array[]::uuid[];
  v_items_out uuid[] := array[]::uuid[];
  v_count integer := 0;
  v_bad integer;
begin
  if not public.campus_can_manage_team(p_team_id) then raise exception 'team_manager_required'; end if;
  if char_length(v_name) < 1 or char_length(v_name) > 120 then raise exception 'task_title_invalid'; end if;
  begin v_scope := p_scope::campus_task_scope;
  exception when others then raise exception 'task_scope_invalid'; end;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) < 1 then raise exception 'task_items_required'; end if;
  if v_scope = 'team' and p_class_id is not null then raise exception 'task_scope_invalid'; end if;
  if v_scope in ('class','selected_students') and not exists (
    select 1 from public.campus_classes c where c.id = p_class_id and c.team_id = p_team_id and c.active
  ) then raise exception 'class_not_found'; end if;
  if v_scope <> 'selected_students' and coalesce(cardinality(p_student_ids), 0) > 0 then raise exception 'task_recipients_invalid'; end if;
  if v_scope = 'selected_students' and coalesce(cardinality(p_student_ids), 0) < 1 then raise exception 'task_recipients_required'; end if;
  if v_scope = 'selected_students' then
    select count(*) into v_bad
      from unnest(p_student_ids) x(profile_id)
     where not exists (
       select 1 from public.campus_class_members cm
        join public.campus_team_members tm on tm.profile_id = cm.profile_id and tm.team_id = p_team_id
       where cm.class_id = p_class_id and cm.profile_id = x.profile_id
         and cm.active and tm.active and tm.role = 'student'
     );
    if v_bad > 0 or cardinality(p_student_ids) <> (select count(distinct x) from unnest(p_student_ids) x) then
      raise exception 'task_recipients_invalid';
    end if;
  end if;

  if v_plan_id is null then
    insert into public.campus_task_plans(team_id, title, scope, class_id, starts_on, created_by)
    values (p_team_id, v_name, v_scope, p_class_id, coalesce(p_starts_on, (now() at time zone 'Asia/Shanghai')::date), v_profile)
    returning id into v_plan_id;
  else
    perform 1 from public.campus_task_plans where id = v_plan_id and team_id = p_team_id and state = 'active' for update;
    if not found then raise exception 'task_plan_not_editable'; end if;
    update public.campus_task_plans
       set title = v_name, scope = v_scope, class_id = p_class_id,
           starts_on = coalesce(p_starts_on, starts_on), updated_at = now()
     where id = v_plan_id;
  end if;

  if v_scope = 'selected_students' then
    delete from public.campus_task_recipients where task_plan_id = v_plan_id;
    insert into public.campus_task_recipients(task_plan_id, profile_id)
    select v_plan_id, x from unnest(p_student_ids) x;
  else
    delete from public.campus_task_recipients where task_plan_id = v_plan_id;
  end if;

  for v_item in select value from jsonb_array_elements(p_items)
  loop
    v_count := v_count + 1;
    if jsonb_typeof(v_item) <> 'object' then raise exception 'task_item_invalid'; end if;
    if nullif(btrim(coalesce(v_item->>'title','')), '') is null
       or char_length(btrim(v_item->>'title')) > 120 then raise exception 'task_item_title_invalid'; end if;
    if jsonb_typeof(v_item->'weekdays') <> 'array' or jsonb_array_length(v_item->'weekdays') not between 1 and 7 then
      raise exception 'task_weekdays_invalid';
    end if;
    select array_agg((x.value)::smallint order by x.ordinality)
      into v_weekdays
      from jsonb_array_elements_text(v_item->'weekdays') with ordinality as x(value, ordinality);
    if exists (select 1 from unnest(v_weekdays) d where d < 1 or d > 7)
       or cardinality(v_weekdays) <> (select count(distinct d) from unnest(v_weekdays) d) then
      raise exception 'task_weekdays_invalid';
    end if;
    begin
      if coalesce(v_item->>'id','') = '' then v_item_id := null; else v_item_id := (v_item->>'id')::uuid; end if;
      perform (v_item->>'deadline_time')::time;
    exception when others then raise exception 'task_deadline_invalid'; end;
    if v_item_id is null then
      insert into public.campus_task_items(task_plan_id, title, deadline_time, weekdays, position)
      values (v_plan_id, btrim(v_item->>'title'), (v_item->>'deadline_time')::time, v_weekdays, v_count - 1)
      returning id into v_item_id;
    else
      update public.campus_task_items
         set title = btrim(v_item->>'title'), deadline_time = (v_item->>'deadline_time')::time,
             weekdays = v_weekdays, position = v_count - 1, active = true, updated_at = now()
       where id = v_item_id and task_plan_id = v_plan_id;
      if not found then raise exception 'task_item_not_found'; end if;
    end if;
    v_keep := array_append(v_keep, v_item_id);
    v_items_out := array_append(v_items_out, v_item_id);
  end loop;

  update public.campus_task_items set active = false, updated_at = now()
   where task_plan_id = v_plan_id and active and not (id = any(v_keep));
  return jsonb_build_object('task_plan_id', v_plan_id, 'task_item_ids', to_jsonb(v_items_out));
end $$;

create or replace function public.campus_task_action(p_plan_id uuid, p_action text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_plan public.campus_task_plans%rowtype;
begin
  select * into v_plan from public.campus_task_plans where id = p_plan_id for update;
  if v_plan.id is null then raise exception 'task_plan_not_found'; end if;
  if not public.campus_can_manage_team(v_plan.team_id) then raise exception 'team_manager_required'; end if;
  if v_plan.state <> 'active' then raise exception 'task_plan_not_active'; end if;
  if p_action = 'withdraw' then
    update public.campus_task_plans set state = 'withdrawn', withdrawn_at = now(), updated_at = now() where id = p_plan_id;
  elsif p_action = 'end' then
    update public.campus_task_plans set state = 'ended', ended_at = now(), updated_at = now() where id = p_plan_id;
  elsif p_action = 'delete' then
    update public.campus_task_plans set state = 'hidden', hidden_at = now(), updated_at = now() where id = p_plan_id;
  else
    raise exception 'task_action_invalid';
  end if;
  return jsonb_build_object('task_plan_id', p_plan_id, 'state', case p_action when 'withdraw' then 'withdrawn' when 'end' then 'ended' else 'hidden' end);
end $$;

-- ---------- 图片打卡 ----------
create or replace function public.campus_submit_checkin(
  p_task_item_id uuid,
  p_checkin_date date,
  p_photos jsonb
) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_profile uuid := public.campus_my_profile_id();
  v_uid text := public.campus_jwt_uid();
  v_item public.campus_task_items%rowtype;
  v_plan public.campus_task_plans%rowtype;
  v_team uuid;
  v_due timestamptz;
  v_submitted timestamptz := now();
  v_late integer;
  v_checkin uuid;
  v_photo jsonb;
  v_path text;
  v_thumb text;
  v_count integer := 0;
begin
  if v_profile is null or not exists (
    select 1 from public.campus_profiles p where p.id = v_profile and p.account_type = 'student' and p.active
  ) then raise exception 'student_only'; end if;
  if jsonb_typeof(p_photos) <> 'array' or jsonb_array_length(p_photos) not between 1 and 3 then
    raise exception 'photo_count_invalid';
  end if;
  select ti.* into v_item
    from public.campus_task_items ti
   where ti.id = p_task_item_id and ti.active;
  if v_item.id is null then raise exception 'task_item_not_found'; end if;
  select p.* into v_plan from public.campus_task_plans p where p.id = v_item.task_plan_id;
  if v_plan.id is null or v_plan.state <> 'active' then raise exception 'task_not_active'; end if;
  if not exists (select 1 from public.campus_teams t where t.id = v_plan.team_id and not t.hidden) then
    raise exception 'team_not_found';
  end if;
  if p_checkin_date < v_plan.starts_on
     or p_checkin_date > (now() at time zone 'Asia/Shanghai')::date then raise exception 'checkin_date_invalid'; end if;
  if not extract(isodow from p_checkin_date)::smallint = any(v_item.weekdays) then raise exception 'not_scheduled_day'; end if;
  if not public.campus_profile_assigned_to_plan(v_plan.id, v_profile) then raise exception 'not_task_recipient'; end if;
  v_due := (p_checkin_date + v_item.deadline_time) at time zone 'Asia/Shanghai';
  if v_submitted > v_due + interval '24 hours' then raise exception 'checkin_window_closed'; end if;
  v_late := greatest(0, floor(extract(epoch from (v_submitted - v_due)))::integer);
  v_team := v_plan.team_id;

  insert into public.campus_checkins(team_id, task_item_id, profile_id, checkin_date, task_title, due_at,
                                      submitted_at, state, late_seconds)
  values (v_team, v_item.id, v_profile, p_checkin_date, v_item.title, v_due, v_submitted,
          case when v_late > 0 then 'late'::campus_checkin_state else 'on_time'::campus_checkin_state end,
          v_late)
  returning id into v_checkin;

  for v_photo in select value from jsonb_array_elements(p_photos)
  loop
    v_count := v_count + 1;
    v_path := nullif(btrim(coalesce(v_photo->>'path','')), '');
    v_thumb := nullif(btrim(coalesce(v_photo->>'thumb_path','')), '');
    if v_path is null or split_part(v_path, '/', 1) <> 'campus'
       or split_part(v_path, '/', 2) <> v_team::text
       or split_part(v_path, '/', 3) <> v_uid
       or v_path ~ '[?#]'
       or (v_thumb is not null and (split_part(v_thumb, '/', 1) <> 'campus'
           or split_part(v_thumb, '/', 2) <> v_team::text
           or split_part(v_thumb, '/', 3) <> v_uid or v_thumb ~ '[?#]')) then
      raise exception 'photo_path_invalid';
    end if;
    if not exists (
      select 1 from storage.objects o
       where o.bucket_id = 'campus-checkins'
         and o.name = v_path
         and o.metadata->>'mimetype' in ('image/jpeg', 'image/png')
    ) then
      raise exception 'photo_not_uploaded';
    end if;
    if v_thumb is not null and not exists (
      select 1 from storage.objects o
       where o.bucket_id = 'campus-checkins'
         and o.name = v_thumb
         and o.metadata->>'mimetype' in ('image/jpeg', 'image/png')
    ) then
      raise exception 'photo_thumbnail_not_uploaded';
    end if;
    insert into public.campus_checkin_photos(checkin_id, path, thumb_path,
      width, height, bytes)
    values (v_checkin, v_path, v_thumb,
      nullif(v_photo->>'width','')::integer,
      nullif(v_photo->>'height','')::integer,
      nullif(v_photo->>'bytes','')::integer);
  end loop;

  return jsonb_build_object('checkin_id', v_checkin, 'state', case when v_late > 0 then 'late' else 'on_time' end,
                            'late_seconds', v_late, 'late_minutes', ceil(v_late / 60.0));
end $$;

-- ---------- 角色隔离的数据权限 ----------
grant usage on schema public to authenticated;
grant usage on type campus_account_type, campus_invite_type, campus_member_role,
  campus_task_scope, campus_task_state, campus_checkin_state to authenticated;
grant select on campus_profiles, campus_teams, campus_team_members, campus_classes,
  campus_class_members, campus_task_plans, campus_task_recipients, campus_task_items,
  campus_checkins, campus_checkin_photos to authenticated;
grant select on campus_invite_codes to authenticated;
grant update (display_name, updated_at) on campus_profiles to authenticated;

alter table campus_profiles enable row level security;
alter table campus_system_admins enable row level security;
alter table campus_teams enable row level security;
alter table campus_team_members enable row level security;
alter table campus_invite_codes enable row level security;
alter table campus_invite_attempts enable row level security;
alter table campus_classes enable row level security;
alter table campus_class_members enable row level security;
alter table campus_task_plans enable row level security;
alter table campus_task_recipients enable row level security;
alter table campus_task_items enable row level security;
alter table campus_checkins enable row level security;
alter table campus_checkin_photos enable row level security;
alter table campus_photo_purge_queue enable row level security;

drop policy if exists campus_profiles_read on campus_profiles;
create policy campus_profiles_read on campus_profiles for select to authenticated
  using (public.campus_can_read_profile(id));
drop policy if exists campus_profiles_update_self on campus_profiles;
create policy campus_profiles_update_self on campus_profiles for update to authenticated
  using (auth_uid = public.campus_jwt_uid()) with check (auth_uid = public.campus_jwt_uid());

drop policy if exists campus_admin_rows_read on campus_system_admins;
create policy campus_admin_rows_read on campus_system_admins for select to authenticated
  using (auth_uid = public.campus_jwt_uid());

drop policy if exists campus_teams_read on campus_teams;
create policy campus_teams_read on campus_teams for select to authenticated
  using (public.campus_can_read_team(id));

drop policy if exists campus_team_members_read on campus_team_members;
create policy campus_team_members_read on campus_team_members for select to authenticated
  using (public.campus_can_read_team(team_id));

drop policy if exists campus_invites_admin_read on campus_invite_codes;
create policy campus_invites_admin_read on campus_invite_codes for select to authenticated
  using (public.campus_is_system_admin());

drop policy if exists campus_classes_read on campus_classes;
create policy campus_classes_read on campus_classes for select to authenticated
  using (public.campus_can_read_class(id));

drop policy if exists campus_class_members_read on campus_class_members;
create policy campus_class_members_read on campus_class_members for select to authenticated
  using (public.campus_can_read_class(class_id));

drop policy if exists campus_task_plans_read on campus_task_plans;
create policy campus_task_plans_read on campus_task_plans for select to authenticated
  using (public.campus_can_read_task_plan(id));

drop policy if exists campus_task_recipients_read on campus_task_recipients;
create policy campus_task_recipients_read on campus_task_recipients for select to authenticated
  using (public.campus_is_system_admin() or exists (
    select 1 from public.campus_task_plans p
     where p.id = task_plan_id and public.campus_can_manage_team(p.team_id)
  ) or profile_id = public.campus_my_profile_id());

drop policy if exists campus_task_items_read on campus_task_items;
create policy campus_task_items_read on campus_task_items for select to authenticated
  using (public.campus_can_read_task_plan(task_plan_id));

drop policy if exists campus_checkins_read on campus_checkins;
create policy campus_checkins_read on campus_checkins for select to authenticated
  using (public.campus_can_read_team(team_id));

drop policy if exists campus_checkin_photos_read on campus_checkin_photos;
create policy campus_checkin_photos_read on campus_checkin_photos for select to authenticated
  using (public.campus_can_read_checkin(checkin_id));

-- Nothing in invite, team membership, task, submission, or purge tables is directly writable by clients.
revoke all on campus_system_admins, campus_invite_codes, campus_invite_attempts, campus_photo_purge_queue from anon, authenticated;
revoke insert, update, delete on campus_profiles, campus_teams, campus_team_members, campus_classes,
  campus_class_members, campus_task_plans, campus_task_recipients, campus_task_items,
  campus_checkins, campus_checkin_photos from anon, authenticated;
grant select on campus_invite_codes to authenticated;
grant select on campus_system_admins to authenticated;

revoke all on function public.campus_new_code(text) from public, anon, authenticated;
revoke all on function public.campus_record_invite_failure(text) from public, anon, authenticated;
revoke all on function public.campus_jwt_uid() from public, anon;
revoke all on function public.campus_my_profile_id() from public, anon, authenticated;
revoke all on function public.campus_is_system_admin() from public, anon, authenticated;
revoke all on function public.campus_has_team_role(uuid, campus_member_role[]) from public, anon, authenticated;
revoke all on function public.campus_can_read_team(uuid) from public, anon, authenticated;
revoke all on function public.campus_can_manage_team(uuid) from public, anon, authenticated;
revoke all on function public.campus_can_read_profile(uuid) from public, anon, authenticated;
revoke all on function public.campus_can_read_class(uuid) from public, anon, authenticated;
revoke all on function public.campus_profile_assigned_to_plan(uuid, uuid) from public, anon, authenticated;
revoke all on function public.campus_can_read_task_plan(uuid) from public, anon, authenticated;
revoke all on function public.campus_can_read_checkin(uuid) from public, anon, authenticated;

grant execute on function public.campus_jwt_uid() to authenticated;
grant execute on function public.campus_my_profile_id() to authenticated;
grant execute on function public.campus_is_system_admin() to authenticated;
grant execute on function public.campus_has_team_role(uuid, campus_member_role[]) to authenticated;
grant execute on function public.campus_can_read_team(uuid) to authenticated;
grant execute on function public.campus_can_manage_team(uuid) to authenticated;
grant execute on function public.campus_can_read_profile(uuid) to authenticated;
grant execute on function public.campus_can_read_class(uuid) to authenticated;
grant execute on function public.campus_profile_assigned_to_plan(uuid, uuid) to authenticated;
grant execute on function public.campus_can_read_task_plan(uuid) to authenticated;
grant execute on function public.campus_can_read_checkin(uuid) to authenticated;

revoke all on function public.campus_issue_invite(text, integer, uuid, timestamptz) from public, anon;
revoke all on function public.campus_revoke_invite(uuid) from public, anon;
revoke all on function public.campus_register_with_invite(text, text) from public, anon;
revoke all on function public.campus_lookup_team_code(text) from public, anon;
revoke all on function public.campus_join_team(text) from public, anon;
revoke all on function public.campus_create_team(text) from public, anon;
revoke all on function public.campus_hide_team(uuid) from public, anon;
revoke all on function public.campus_create_class(uuid, text) from public, anon;
revoke all on function public.campus_lookup_class_code(text) from public, anon;
revoke all on function public.campus_join_class(text) from public, anon;
revoke all on function public.campus_save_task_plan(uuid, uuid, text, text, uuid, date, uuid[], jsonb) from public, anon;
revoke all on function public.campus_task_action(uuid, text) from public, anon;
revoke all on function public.campus_submit_checkin(uuid, date, jsonb) from public, anon;

grant execute on function public.campus_issue_invite(text, integer, uuid, timestamptz) to authenticated;
grant execute on function public.campus_revoke_invite(uuid) to authenticated;
grant execute on function public.campus_register_with_invite(text, text) to authenticated;
grant execute on function public.campus_lookup_team_code(text) to authenticated;
grant execute on function public.campus_join_team(text) to authenticated;
grant execute on function public.campus_create_team(text) to authenticated;
grant execute on function public.campus_hide_team(uuid) to authenticated;
grant execute on function public.campus_create_class(uuid, text) to authenticated;
grant execute on function public.campus_lookup_class_code(text) to authenticated;
grant execute on function public.campus_join_class(text) to authenticated;
grant execute on function public.campus_save_task_plan(uuid, uuid, text, text, uuid, date, uuid[], jsonb) to authenticated;
grant execute on function public.campus_task_action(uuid, text) to authenticated;
grant execute on function public.campus_submit_checkin(uuid, date, jsonb) to authenticated;

commit;
