-- 小事打卡 · 第 16 步：教师邀请码一码多团队
--
-- 背景：原来一个教师码只能绑一个团队，给 4 个团队就要生成 4 个码。
-- 现在一个教师码可以绑多个团队；教师注册时从该码的团队列表里选一个加入。
--
-- 改动：
--   1. campus_invite_codes 增加 team_ids uuid[]（老码回填为单元素）
--   2. 放宽约束：教师码 team_id 与 team_ids 至少有其一
--   3. 替换 campus_issue_invite：接受 p_team_ids 数组，签一个码
--   4. 新增 campus_invite_public_info：注册页用，匿名可查码对应的团队列表
--   5. 替换 campus_register_with_invite：教师注册时指定团队（必须在码的列表内）
--
-- 执行顺序：14 之后（15 无依赖，可先用后装）。整份可重复跑。

begin;

alter table public.campus_invite_codes add column if not exists team_ids uuid[] not null default '{}'::uuid[];

update public.campus_invite_codes
   set team_ids = array[team_id]
 where invite_type = 'teacher' and team_id is not null
   and (team_ids is null or cardinality(team_ids) = 0);

alter table public.campus_invite_codes drop constraint if exists campus_invite_codes_check1;
alter table public.campus_invite_codes add constraint campus_invite_codes_check1 check (
  (invite_type = 'teacher' and (team_id is not null or cardinality(team_ids) > 0))
  or (invite_type <> 'teacher' and team_id is null and cardinality(team_ids) = 0)
);

-- 签发：教师码一次绑多个团队，只生成一个码
drop function if exists public.campus_issue_invite(text, integer, uuid, timestamptz);
create or replace function public.campus_issue_invite(
  p_type text,
  p_max_uses integer,
  p_team_id uuid default null,
  p_expires_at timestamptz default null,
  p_team_ids uuid[] default null
) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_type campus_invite_type;
  v_code text;
  v_id uuid;
  v_ids uuid[];
  v_first uuid;
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  if p_max_uses is null or p_max_uses < 1 then raise exception 'invalid_max_uses'; end if;
  begin v_type := p_type::campus_invite_type;
  exception when others then raise exception 'invalid_invite_type'; end;

  select array_agg(distinct x order by x) into v_ids
    from unnest(coalesce(p_team_ids, '{}'::uuid[]) || coalesce(array[p_team_id], '{}'::uuid[])) x
   where x is not null;

  if v_type = 'teacher' then
    if v_ids is null or cardinality(v_ids) = 0 then raise exception 'invite_scope_invalid'; end if;
    if exists (
      select 1 from unnest(v_ids) x
       where not exists (select 1 from public.campus_teams t where t.id = x and not t.hidden)
    ) then raise exception 'team_not_found'; end if;
    v_first := v_ids[1];
  else
    if v_ids is not null and cardinality(v_ids) > 0 then raise exception 'invite_scope_invalid'; end if;
    v_ids := '{}'::uuid[];
    v_first := null;
  end if;

  if p_expires_at is not null and p_expires_at <= now() then raise exception 'expiry_in_past'; end if;

  v_code := public.campus_new_code('invite');
  insert into public.campus_invite_codes(code, invite_type, team_id, team_ids, max_uses, expires_at, created_by)
  values (v_code, v_type, v_first, v_ids, p_max_uses, p_expires_at, public.campus_jwt_uid())
  returning id into v_id;

  return jsonb_build_object('id', v_id, 'code', v_code, 'type', v_type, 'team_id', v_first,
                            'team_ids', v_ids, 'max_uses', p_max_uses, 'used_count', 0, 'expires_at', p_expires_at);
end $$;

-- 注册页查询：这个码是什么类型、能进哪些团队（匿名可调，仅返回名称，不含用量）
create or replace function public.campus_invite_public_info(p_code text)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_inv public.campus_invite_codes%rowtype;
  v_ids uuid[];
  v_teams jsonb;
begin
  select * into v_inv from public.campus_invite_codes
   where code = upper(btrim(coalesce(p_code, '')));
  if v_inv.id is null or v_inv.revoked_at is not null
     or (v_inv.expires_at is not null and v_inv.expires_at <= now())
     or v_inv.used_count >= v_inv.max_uses then
    return jsonb_build_object('valid', false);
  end if;
  v_ids := coalesce(nullif(v_inv.team_ids, '{}'::uuid[]), coalesce(array[v_inv.team_id], '{}'::uuid[]));
  select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'team_code', t.team_code) order by t.name), '[]'::jsonb)
    into v_teams
    from public.campus_teams t
   where t.id = any(v_ids) and not t.hidden;
  return jsonb_build_object('valid', true, 'invite_type', v_inv.invite_type,
                            'team_count', jsonb_array_length(v_teams), 'teams', v_teams);
end $$;

-- 注册：教师从码的团队列表里选一个
drop function if exists public.campus_register_with_invite(text, text);
create or replace function public.campus_register_with_invite(
  p_code text,
  p_full_name text,
  p_team_id uuid default null
) returns jsonb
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
  v_ids uuid[];
  v_team uuid;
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

  v_ids := coalesce(nullif(v_inv.team_ids, '{}'::uuid[]), coalesce(array[v_inv.team_id], '{}'::uuid[]));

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
    v_team := coalesce(p_team_id, v_ids[1]);
    if v_team is null or not (v_team = any(v_ids)) then
      raise exception 'team_not_in_invite';
    end if;
    if not exists (select 1 from public.campus_teams t where t.id = v_team and not t.hidden) then
      raise exception 'team_not_found';
    end if;
    if exists (select 1 from public.campus_team_members m
                where m.profile_id = v_profile.id and m.team_id = v_team and m.active) then
      raise exception 'already_in_team';
    end if;
    insert into public.campus_team_members(team_id, profile_id, role)
    values (v_team, v_profile.id, 'teacher');
  end if;

  update public.campus_invite_codes set used_count = used_count + 1 where id = v_inv.id;
  delete from public.campus_invite_attempts where auth_uid = v_uid;

  return jsonb_build_object('profile_id', v_profile.id, 'account_type', v_profile.account_type,
                            'team_id', case when v_inv.invite_type = 'teacher' then v_team else null end,
                            'created_profile', v_new, 'used_count', v_inv.used_count + 1);
end $$;

revoke all on function public.campus_invite_public_info(text) from public;
grant execute on function public.campus_invite_public_info(text) to anon, authenticated;

commit;
