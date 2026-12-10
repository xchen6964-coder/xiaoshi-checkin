-- 小事打卡 · 第 14 步：账号登录改造（自设账号 / 批量建号 / 邀请码改密）
--
-- 背景：原来注册必须填邮箱，学生没有邮箱就用不了。
-- 现在改成「账号 + 密码」，账号在后台映射成一个内部邮箱（@students.xiaoshi.local），
-- 只用于 Supabase Auth 识别，不收信、不验证、不展示。
--
-- 本文件做四件事：
--   1. campus_profiles 增加 login_name（登录账号）与 must_change_password（初始密码标记）
--   2. campus_login_available      注册页实时查重（匿名可调）
--   3. campus_admin_create_student 管理员批量建号：直接写 auth.users + auth.identities，初始密码 123456
--   4. campus_reset_password_with_invite 学员用「账号 + 学生邀请码」改密码
--
-- 执行顺序：整份在 Supabase SQL Editor 跑一次即可，可重复执行。
-- 前置：pgcrypto（Supabase 默认有）。老邮箱账号不受影响，仍可用邮箱登录。
--
-- ⚠️ 直接写 auth.users 属于官方未公开的用法。本文件按 GoTrue 现有字段动态拼列，
--    字段缺失不会报错；但如果哪天 Supabase 改了口令校验方式，需要重新核对。
--    跑完务必用「批量建号」建 1 个测试账号，然后用它登录一次验证。

begin;

create extension if not exists pgcrypto;

-- ---------- 1. 字段 ----------
alter table public.campus_profiles add column if not exists login_name text;
alter table public.campus_profiles add column if not exists must_change_password boolean not null default false;

create unique index if not exists campus_profiles_login_name_key
  on public.campus_profiles (lower(login_name)) where login_name is not null;

-- GoTrue 读取用户时把这些令牌列当成非空字符串。直接建号若留 NULL，
-- 登录会报 500 "Database error querying schema"。补空串，只影响本系统的合成账号。
update auth.users
   set confirmation_token = coalesce(confirmation_token, ''),
       recovery_token = coalesce(recovery_token, ''),
       email_change = coalesce(email_change, ''),
       email_change_token_new = coalesce(email_change_token_new, ''),
       email_change_token_current = coalesce(email_change_token_current, ''),
       phone_change = coalesce(phone_change, ''),
       phone_change_token = coalesce(phone_change_token, ''),
       reauthentication_token = coalesce(reauthentication_token, ''),
       email_change_confirm_status = coalesce(email_change_confirm_status, 0),
       is_super_admin = coalesce(is_super_admin, false)
 where email like '%@students.xiaoshi.local'
   and (confirmation_token is null or recovery_token is null or email_change is null
        or email_change_token_new is null or email_change_token_current is null
        or phone_change is null or phone_change_token is null or reauthentication_token is null
        or email_change_confirm_status is null or is_super_admin is null);

-- 账号格式：3–20 位，小写字母/数字开头，可含 . _ -
alter table public.campus_profiles drop constraint if exists campus_profiles_login_name_fmt;
alter table public.campus_profiles add constraint campus_profiles_login_name_fmt
  check (login_name is null or login_name ~ '^[a-z0-9][a-z0-9._-]{2,19}$');

-- 改密失败计数（不跟注册邀请码的限速表混用）
create table if not exists public.campus_password_attempts (
  login_key         text primary key,
  fails             int not null default 0,
  window_started_at timestamptz not null default now(),
  locked_until      timestamptz
);
alter table public.campus_password_attempts enable row level security;
revoke all on public.campus_password_attempts from anon, authenticated;

-- ---------- 2. 工具函数 ----------
-- 账号 → 内部邮箱。带 @ 的原样当邮箱（兼容老账号）。
create or replace function public.campus_login_email(p_login text)
returns text language sql immutable
as $$
  select case
    when position('@' in btrim(coalesce(p_login, ''))) > 0 then lower(btrim(p_login))
    else lower(btrim(coalesce(p_login, ''))) || '@students.xiaoshi.local'
  end
$$;

create or replace function public.campus_login_valid(p_login text)
returns boolean language sql immutable
as $$
  select coalesce(p_login, '') ~ '^[a-z0-9][a-z0-9._-]{2,19}$'
$$;

create or replace function public.campus_login_available(p_login text)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_login text := lower(btrim(coalesce(p_login, '')));
begin
  if not public.campus_login_valid(v_login) then
    return jsonb_build_object('available', false, 'reason', 'format');
  end if;
  if exists (select 1 from public.campus_profiles p where lower(p.login_name) = v_login) then
    return jsonb_build_object('available', false, 'reason', 'taken');
  end if;
  begin
    if exists (select 1 from auth.users u where lower(u.email) = public.campus_login_email(v_login)) then
      return jsonb_build_object('available', false, 'reason', 'taken');
    end if;
  exception when insufficient_privilege or undefined_table then
    null; -- 读不到 auth.users 时只按 profiles 判断
  end;
  return jsonb_build_object('available', true, 'reason', null);
end $$;

-- ---------- 3. 管理员批量建号 ----------
-- 逐个调用，前端循环，避免一次请求超时。失败返回 {error}，不抛异常，方便批量继续。
create or replace function public.campus_admin_create_student(
  p_name text,
  p_login text,
  p_password text default '123456'
) returns jsonb
language plpgsql volatile security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_name  text := btrim(coalesce(p_name, ''));
  v_login text := lower(btrim(coalesce(p_login, '')));
  v_pw    text := coalesce(nullif(p_password, ''), '123456');
  v_email text;
  v_uid   uuid;
  v_cols  text;
  v_vals  text;
  v_pid   uuid;
begin
  if not public.campus_is_system_admin() then
    raise exception 'admin_only';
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

  v_email := public.campus_login_email(v_login);

  -- 只插入当前库里真实存在的列，兼容不同 GoTrue 版本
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
        when 'raw_user_meta_data' then quote_literal(jsonb_build_object('full_name', v_name, 'login_name', v_login)::text) || '::jsonb'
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

  -- identities：email 列在新版本是生成列，这里只写稳定存在的老列，列与值同步裁剪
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
    -- identities 写失败不阻断：口令登录只依赖 users 表，这里留痕方便排查
    raise warning 'campus_admin_create_student identity insert failed: %', sqlerrm;
  end;

  insert into public.campus_profiles(auth_uid, display_name, account_type, login_name, must_change_password)
  values (v_uid::text, v_name, 'student', v_login, true)
  returning id into v_pid;

  return jsonb_build_object('ok', true, 'login', v_login, 'profile_id', v_pid, 'auth_uid', v_uid,
                            'initial_password', v_pw);
end $$;

-- ---------- 4. 学员用邀请码改密码 ----------
create or replace function public.campus_reset_password_with_invite(
  p_login text,
  p_invite text,
  p_new_password text
) returns jsonb
language plpgsql volatile security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_login text := lower(btrim(coalesce(p_login, '')));
  v_code  text := upper(btrim(coalesce(p_invite, '')));
  v_pw    text := coalesce(p_new_password, '');
  v_key   text := lower(btrim(coalesce(p_login, '')));
  v_try   public.campus_password_attempts%rowtype;
  v_inv   public.campus_invite_codes%rowtype;
  v_prof  public.campus_profiles%rowtype;
begin
  if not public.campus_login_valid(v_login) then
    return jsonb_build_object('error', 'login_format');
  end if;
  if char_length(v_pw) < 6 then
    return jsonb_build_object('error', 'password_too_short');
  end if;
  if v_code = '' then
    return jsonb_build_object('error', 'invite_required');
  end if;

  insert into public.campus_password_attempts(login_key) values (v_key)
  on conflict (login_key) do nothing;

  select * into v_try from public.campus_password_attempts where login_key = v_key for update;
  if v_try.locked_until is not null and v_try.locked_until > now() then
    return jsonb_build_object('error', 'rate_limited', 'retry_after', v_try.locked_until);
  end if;

  select * into v_inv from public.campus_invite_codes where code = v_code;
  select * into v_prof from public.campus_profiles
   where lower(login_name) = v_login and account_type = 'student' and active;

  if v_inv.id is null or v_inv.invite_type <> 'student' or v_inv.revoked_at is not null
     or (v_inv.expires_at is not null and v_inv.expires_at <= now())
     or v_prof.id is null then
    update public.campus_password_attempts
       set fails = case when window_started_at < now() - interval '15 minutes' then 1 else fails + 1 end,
           window_started_at = case when window_started_at < now() - interval '15 minutes' then now() else window_started_at end,
           locked_until = case
             when (case when window_started_at < now() - interval '15 minutes' then 1 else fails + 1 end) >= 5
             then now() + interval '15 minutes' else null end
     where login_key = v_key;
    return jsonb_build_object('error', 'invalid');
  end if;

  update auth.users
     set encrypted_password = crypt(v_pw, gen_salt('bf')),
         updated_at = now()
   where id = v_prof.auth_uid::uuid;

  update public.campus_profiles
     set must_change_password = false, updated_at = now()
   where id = v_prof.id;

  delete from public.campus_password_attempts where login_key = v_key;

  return jsonb_build_object('ok', true, 'login', v_login);
end $$;

-- 用户自己改完密码后清掉「初始密码」标记
create or replace function public.campus_clear_must_change()
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_uid text := public.campus_jwt_uid();
  v_n int;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  update public.campus_profiles set must_change_password = false, updated_at = now()
   where auth_uid = v_uid and must_change_password;
  get diagnostics v_n = row_count;
  return jsonb_build_object('cleared', v_n);
end $$;

-- 自助注册成功后补写账号名（注册函数在 09，签名不动，避免老调用失效）
create or replace function public.campus_set_login_name(p_login text)
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_uid   text := public.campus_jwt_uid();
  v_login text := lower(btrim(coalesce(p_login, '')));
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  if not public.campus_login_valid(v_login) then return jsonb_build_object('error', 'login_format'); end if;
  if exists (select 1 from public.campus_profiles p
              where lower(p.login_name) = v_login and p.auth_uid <> v_uid) then
    return jsonb_build_object('error', 'login_taken');
  end if;
  update public.campus_profiles
     set login_name = v_login, updated_at = now()
   where auth_uid = v_uid and login_name is null;
  if not found then
    if exists (select 1 from public.campus_profiles p where p.auth_uid = v_uid and lower(p.login_name) = v_login) then
      return jsonb_build_object('ok', true, 'login', v_login);
    end if;
    return jsonb_build_object('error', 'login_locked');
  end if;
  return jsonb_build_object('ok', true, 'login', v_login);
end $$;

-- 当前登录账号的账号名与初始密码标记（前端用来提示改密）
create or replace function public.campus_my_flags()
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_uid text := public.campus_jwt_uid();
  v jsonb;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select jsonb_build_object('login_name', p.login_name, 'must_change_password', p.must_change_password)
    into v
    from public.campus_profiles p where p.auth_uid = v_uid;
  return coalesce(v, '{}'::jsonb);
end $$;

-- ---------- 5. 权限 ----------
revoke all on function public.campus_admin_create_student(text, text, text) from public, anon;
revoke all on function public.campus_clear_must_change() from public, anon;
revoke all on function public.campus_my_flags() from public, anon;
revoke all on function public.campus_set_login_name(text) from public, anon;
revoke all on function public.campus_login_available(text) from public;
revoke all on function public.campus_reset_password_with_invite(text, text, text) from public;
grant execute on function public.campus_admin_create_student(text, text, text) to authenticated;
grant execute on function public.campus_login_available(text) to anon, authenticated;
grant execute on function public.campus_reset_password_with_invite(text, text, text) to anon, authenticated;
grant execute on function public.campus_clear_must_change() to authenticated;
grant execute on function public.campus_my_flags() to authenticated;
grant execute on function public.campus_set_login_name(text) to authenticated;

commit;

-- 自检（可单独跑）：
-- select public.campus_login_available('zhangsan');
-- select login_name, display_name, must_change_password from campus_profiles where login_name is not null limit 20;
