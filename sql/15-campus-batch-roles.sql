-- 小事打卡 · 第 15 步：批量建号支持教师与负责人 + 管理员团队总览
--
-- 背景：14 号脚本只能建学生。管理员要给老师建号时，还需要先看全部团队，
-- 而不是在顶栏单选一个团队。本文件新增：
--   1. campus_admin_team_overview()  一次返回全部团队、负责人、学生与教师人数
--   2. campus_admin_create_account() 按角色建号：student / teacher / team_leader
--
-- 规则：
--   - 学生：不绑团队（与 14 一致）。
--   - 教师：必须指定一个在用团队，建号即入队（role=teacher，立即生效）。
--   - 负责人：必须指定一个「目前没有负责人」的在用团队，次日 00:00 生效（沿用 13 的规则）。
--   - 建出来的账号仍需前端用 14 的改密流程，teacher/leader 也能用学生邀请码改密？否——
--     只有学生能改密；教师与负责人由维护人员在后台重置。
--
-- 执行顺序：14 之后，整份可重复跑。

begin;

create or replace function public.campus_admin_team_overview()
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_today date := public.campus_shanghai_today();
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', t.id,
      'name', t.name,
      'team_code', t.team_code,
      'hidden', t.hidden,
      'leader_count', (
        select count(*)::int from public.campus_team_members m
         where m.team_id = t.id and m.role = 'team_leader' and m.active),
      'current_leader_count', (
        select count(*)::int from public.campus_team_members m
         where m.team_id = t.id and m.role = 'team_leader' and m.active
           and (m.joined_at at time zone 'Asia/Shanghai')::date <= v_today),
      'student_count', (
        select count(*)::int from public.campus_team_members m
         where m.team_id = t.id and m.role = 'student' and m.active),
      'teacher_count', (
        select count(*)::int from public.campus_team_members m
         where m.team_id = t.id and m.role = 'teacher' and m.active),
      'leader_names', coalesce((
        select jsonb_agg(p.display_name order by p.display_name)
          from public.campus_team_members m
          join public.campus_profiles p on p.id = m.profile_id
         where m.team_id = t.id and m.role = 'team_leader' and m.active), '[]'::jsonb)
    ) order by t.name, t.id), '[]'::jsonb)
    from public.campus_teams t
  );
end $$;

create or replace function public.campus_admin_create_account(
  p_name text,
  p_login text,
  p_password text default '123456',
  p_role text default 'student',
  p_team_id uuid default null
) returns jsonb
language plpgsql volatile security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_name  text := btrim(coalesce(p_name, ''));
  v_login text := lower(btrim(coalesce(p_login, '')));
  v_pw    text := coalesce(nullif(p_password, ''), '123456');
  v_role  text := lower(btrim(coalesce(p_role, 'student')));
  v_email text;
  v_uid   uuid;
  v_cols  text;
  v_vals  text;
  v_pid   uuid;
  v_team  public.campus_teams%rowtype;
  v_joined timestamptz;
  v_effective date := public.campus_shanghai_today() + 1;
begin
  if not public.campus_is_system_admin() then raise exception 'admin_only'; end if;
  if v_role not in ('student', 'teacher', 'team_leader') then
    return jsonb_build_object('error', 'role_invalid');
  end if;
  if char_length(v_name) < 1 or char_length(v_name) > 80 then
    return jsonb_build_object('error', 'name_invalid');
  end if;
  if not public.campus_login_valid(v_login) then
    return jsonb_build_object('error', 'login_format', 'login', v_login);
  end if;
  if char_length(v_pw) < 6 then
    return jsonb_build_object('error', 'password_too_short');
  end if;
  if exists (select 1 from public.campus_profiles p where lower(p.login_name) = v_login) then
    return jsonb_build_object('error', 'login_taken', 'login', v_login);
  end if;

  if v_role in ('teacher', 'team_leader') then
    if p_team_id is null then
      return jsonb_build_object('error', 'team_required');
    end if;
    select * into v_team from public.campus_teams t where t.id = p_team_id;
    if v_team.id is null then return jsonb_build_object('error', 'team_not_found'); end if;
    if v_team.hidden then return jsonb_build_object('error', 'team_hidden'); end if;
  end if;

  if v_role = 'team_leader' and exists (
    select 1 from public.campus_team_members m
     where m.team_id = p_team_id and m.role = 'team_leader' and m.active
       and (m.joined_at at time zone 'Asia/Shanghai')::date <= public.campus_shanghai_today()
  ) then
    return jsonb_build_object('error', 'team_has_leader');
  end if;

  v_email := public.campus_login_email(v_login);
  if exists (select 1 from auth.users u where lower(u.email) = v_email) then
    return jsonb_build_object('error', 'login_taken', 'login', v_login);
  end if;

  select string_agg(format('%I', c), ', ') into v_cols
    from unnest(array['id','instance_id','aud','role','email','encrypted_password',
                      'email_confirmed_at','confirmation_token','recovery_token','email_change',
                      'email_change_token_new','email_change_token_current',
                      'phone_change','phone_change_token','reauthentication_token',
                      'email_change_confirm_status','is_super_admin',
                      'created_at','updated_at',
                      'raw_app_meta_data','raw_user_meta_data','is_sso_user','is_anonymous']) c
   where exists (select 1 from information_schema.columns
                  where table_schema = 'auth' and table_name = 'users' and column_name = c);

  select string_agg(v, ', ') into v_vals
    from (
      select case c
        when 'id' then quote_literal(gen_random_uuid()::text) || '::uuid'
        when 'instance_id' then quote_literal('00000000-0000-0000-0000-000000000000') || '::uuid'
        when 'aud' then quote_literal('authenticated')
        when 'role' then quote_literal('authenticated')
        when 'email' then quote_literal(v_email)
        when 'encrypted_password' then quote_literal(crypt(v_pw, gen_salt('bf')))
        when 'email_confirmed_at' then 'now()'
        when 'confirmation_token' then quote_literal('')
        when 'recovery_token' then quote_literal('')
        when 'email_change' then quote_literal('')
        when 'email_change_token_new' then quote_literal('')
        when 'email_change_token_current' then quote_literal('')
        when 'phone_change' then quote_literal('')
        when 'phone_change_token' then quote_literal('')
        when 'reauthentication_token' then quote_literal('')
        when 'email_change_confirm_status' then '0'
        when 'is_super_admin' then 'false'
        when 'created_at' then 'now()'
        when 'updated_at' then 'now()'
        when 'raw_app_meta_data' then quote_literal(jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email'))::text) || '::jsonb'
        when 'raw_user_meta_data' then quote_literal(jsonb_build_object('full_name', v_name, 'login_name', v_login, 'role', v_role)::text) || '::jsonb'
        when 'is_sso_user' then 'false'
        when 'is_anonymous' then 'false'
      end as v, ordinality
        from unnest(array['id','instance_id','aud','role','email','encrypted_password',
                          'email_confirmed_at','confirmation_token','recovery_token','email_change',
                          'email_change_token_new','email_change_token_current',
                          'phone_change','phone_change_token','reauthentication_token',
                          'email_change_confirm_status','is_super_admin',
                          'created_at','updated_at',
                          'raw_app_meta_data','raw_user_meta_data','is_sso_user','is_anonymous'])
             with ordinality as t(c, ordinality)
       where exists (select 1 from information_schema.columns
                      where table_schema = 'auth' and table_name = 'users' and column_name = c)
       order by ordinality
    ) s;

  begin
    execute format('insert into auth.users (%s) values (%s) returning id', v_cols, v_vals) into v_uid;
  exception when unique_violation then
    return jsonb_build_object('error', 'login_taken', 'login', v_login);
  end;

  begin
    select string_agg(format('%I', c), ', '), string_agg(v, ', ')
      into v_cols, v_vals
      from (
        select c, case c
                 when 'id' then quote_literal(gen_random_uuid()::text) || '::uuid'
                 when 'user_id' then quote_literal(v_uid::text) || '::uuid'
                 when 'provider' then quote_literal('email')
                 when 'provider_id' then quote_literal(v_uid::text)
                 when 'identity_data' then quote_literal(jsonb_build_object(
                     'sub', v_uid::text, 'email', v_email,
                     'email_verified', true, 'phone_verified', false)::text) || '::jsonb'
                 when 'last_sign_in_at' then 'now()'
                 when 'created_at' then 'now()'
                 when 'updated_at' then 'now()'
               end as v, ordinality
          from unnest(array['id','user_id','provider','provider_id','identity_data',
                            'last_sign_in_at','created_at','updated_at'])
               with ordinality as t(c, ordinality)
         where exists (select 1 from information_schema.columns
                        where table_schema = 'auth' and table_name = 'identities' and column_name = c)
         order by ordinality
      ) s;
    execute format('insert into auth.identities (%s) values (%s)', v_cols, v_vals);
  exception when others then
    raise warning 'campus_admin_create_account identity insert failed: %', sqlerrm;
  end;

  insert into public.campus_profiles(auth_uid, display_name, account_type, login_name, must_change_password)
  values (v_uid::text, v_name, v_role::campus_account_type, v_login, true)
  returning id into v_pid;

  if v_role = 'teacher' then
    insert into public.campus_team_members(team_id, profile_id, role, joined_at)
    values (p_team_id, v_pid, 'teacher', now());
  elsif v_role = 'team_leader' then
    -- 沿用 13 的规则：首位负责人次日 00:00 生效
    v_joined := (v_effective::timestamp at time zone 'Asia/Shanghai');
    insert into public.campus_team_members(team_id, profile_id, role, joined_at)
    values (p_team_id, v_pid, 'team_leader', v_joined);
    update public.campus_teams
       set leader_profile_id = v_pid, updated_at = now()
     where id = p_team_id and (leader_profile_id is null or leader_profile_id <> v_pid);
  end if;

  return jsonb_build_object('ok', true, 'login', v_login, 'profile_id', v_pid, 'auth_uid', v_uid,
                            'role', v_role, 'team_id', case when v_role = 'student' then null else p_team_id end,
                            'team_name', case when v_role = 'student' then null else v_team.name end,
                            'effective_on', case when v_role = 'team_leader' then v_effective else public.campus_shanghai_today() end,
                            'initial_password', v_pw);
end $$;

revoke all on function public.campus_admin_team_overview() from public, anon;
revoke all on function public.campus_admin_create_account(text, text, text, text, uuid) from public, anon;
grant execute on function public.campus_admin_team_overview() to authenticated;
grant execute on function public.campus_admin_create_account(text, text, text, text, uuid) to authenticated;

commit;
