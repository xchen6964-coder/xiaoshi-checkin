-- 小事打卡 · 第 18 步：3 位团队码、6 位邀请码、教师码自动加入全部团队
-- 在 17 之后执行。保留已有邀请码、账号及成员关系；旧团队码存别名继续可用。
begin;

do $$
begin
  if to_regprocedure('public.campus_admin_create_account(text,text,text,text,uuid)') is null
     or to_regprocedure('public.campus_register_with_invite(text,text,uuid)') is null
     or to_regprocedure('public.campus_team_role_on(uuid,uuid,date)') is null then
    raise exception 'sql18_prerequisites_missing';
  end if;
end $$;
lock table public.campus_teams in share row exclusive mode;

-- 旧团队码用于兼容学生已经收到的加入信息。该表不给客户端直接读取。
create table if not exists public.campus_team_code_aliases (
  legacy_code text primary key,
  team_id uuid not null references public.campus_teams(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.campus_team_code_aliases enable row level security;
revoke all on public.campus_team_code_aliases from public, anon, authenticated;

-- 删除记录后仍占住原码，避免已撤销的数字码被重新签发。
create table if not exists public.campus_retired_invite_codes (
  code text primary key,
  retired_at timestamptz not null default now()
);
alter table public.campus_retired_invite_codes enable row level security;
revoke all on public.campus_retired_invite_codes from public, anon, authenticated;

create temporary table _campus_team_code_map (
  team_id uuid primary key,
  old_code text not null,
  new_code text not null unique
) on commit drop;

do $$
declare v_count integer;
begin
  select count(*) into v_count from public.campus_teams;
  if v_count > 999 then raise exception 'team_code_capacity_exceeded'; end if;
end $$;

-- 已经是 001–999 的代码保持不变，给其他团队按空号顺序分配数字码。
insert into _campus_team_code_map(team_id, old_code, new_code)
select id, team_code, team_code
  from public.campus_teams
 where team_code ~ '^[0-9]{3}$' and team_code <> '000';

with pending as (
  select id, team_code, row_number() over (order by created_at, id) as rn
    from public.campus_teams
   where team_code !~ '^[0-9]{3}$' or team_code = '000'
), available as (
  select lpad(n::text, 3, '0') as code,
         row_number() over (order by n) as rn
    from generate_series(1, 999) as n
   where not exists (
     select 1 from _campus_team_code_map m where m.new_code = lpad(n::text, 3, '0')
   )
     and not exists (select 1 from public.campus_team_code_aliases a where a.legacy_code = lpad(n::text, 3, '0'))
)
insert into _campus_team_code_map(team_id, old_code, new_code)
select p.id, p.team_code, a.code
  from pending p join available a using (rn);

do $$
declare v_count integer; v_mapped integer;
begin
  select count(*) into v_count from public.campus_teams;
  select count(*) into v_mapped from _campus_team_code_map;
  if v_count <> v_mapped then raise exception 'team_code_capacity_exceeded'; end if;
end $$;

insert into public.campus_team_code_aliases(legacy_code, team_id)
select old_code, team_id from _campus_team_code_map where old_code <> new_code
on conflict (legacy_code) do nothing;

do $$
begin
  if exists (
    select 1 from public.campus_team_code_aliases a
    join _campus_team_code_map m on a.legacy_code = m.old_code or a.legacy_code = m.new_code
    where a.team_id <> m.team_id
  ) then raise exception 'team_code_alias_conflict'; end if;
  if exists (
    select 1 from _campus_team_code_map m
    join public.campus_teams t on t.team_code = 'Z' || replace(m.team_id::text, '-', '')
  ) then raise exception 'team_code_remap_collision'; end if;
end $$;

-- 先腾出唯一约束空间，再设置短码；同一事务内外部不会看到中间值。
update public.campus_teams t
   set team_code = 'Z' || replace(t.id::text, '-', '')
  from _campus_team_code_map m
 where t.id = m.team_id and m.old_code <> m.new_code;
update public.campus_teams t
   set team_code = m.new_code
  from _campus_team_code_map m
 where t.id = m.team_id and m.old_code <> m.new_code;

-- 新团队 001–999；新邀请码 000000–999999。班级码保持原有 32 位格式。
create or replace function public.campus_new_code(p_table text) returns text
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_code text;
  v_raw text;
  v_attempt integer := 0;
begin
  if p_table not in ('invite', 'team', 'class') then raise exception 'invalid_code_kind'; end if;
  perform pg_advisory_xact_lock(hashtext('campus_new_code:' || p_table));
  if p_table = 'team' then
    select lpad(n::text, 3, '0') into v_code
      from generate_series(1, 999) as n
     where not exists (select 1 from public.campus_teams where team_code = lpad(n::text, 3, '0'))
       and not exists (select 1 from public.campus_team_code_aliases where legacy_code = lpad(n::text, 3, '0'))
     order by n limit 1;
    if v_code is null then raise exception 'team_code_capacity_exceeded'; end if;
    return v_code;
  end if;
  loop
    v_raw := replace(gen_random_uuid()::text, '-', '');
    if p_table = 'invite' then
      v_code := lpad((('x' || substr(v_raw, 1, 8))::bit(32)::bigint % 1000000)::text, 6, '0');
      exit when not exists (select 1 from public.campus_invite_codes where code = v_code)
            and not exists (select 1 from public.campus_retired_invite_codes where code = v_code);
    else
      v_code := v_raw;
      exit when not exists (select 1 from public.campus_classes where class_code = v_code);
    end if;
    v_attempt := v_attempt + 1;
    if v_attempt >= 2000 then raise exception 'code_generation_failed'; end if;
  end loop;
  return v_code;
end $$;

-- 新代码优先；旧别名继续查到原团队，并对外返回该团队当前 3 位代码。
create or replace function public.campus_lookup_team_code(p_code text)
returns table(team_id uuid, team_name text, team_code text)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare v_profile uuid := public.campus_my_profile_id(); v_code text := upper(btrim(coalesce(p_code, '')));
begin
  if v_profile is null then raise exception 'not_registered'; end if;
  if public.campus_account_type_on(v_profile, public.campus_shanghai_today()) is distinct from 'student' then
    raise exception 'student_only';
  end if;
  if exists (select 1 from public.campus_team_members m where m.profile_id = v_profile and m.role = 'team_leader' and m.active) then
    raise exception 'leader_account_transition';
  end if;
  return query
    select t.id, t.name, t.team_code
      from public.campus_teams t
     where not t.hidden and (
       t.team_code = v_code or exists (
         select 1 from public.campus_team_code_aliases a where a.legacy_code = v_code and a.team_id = t.id
       )
     )
     order by (t.team_code = v_code) desc
     limit 1;
end $$;

create or replace function public.campus_join_team(p_code text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_profile uuid := public.campus_my_profile_id();
  v_uid text := public.campus_jwt_uid();
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_team public.campus_teams%rowtype;
begin
  if v_profile is null then raise exception 'not_registered'; end if;
  if v_uid is not null then perform 1 from auth.users u where u.id::text = v_uid for update; end if;
  perform 1 from public.campus_profiles p where p.id = v_profile for update;
  if not exists (select 1 from public.campus_profiles p where p.id = v_profile and p.active) then raise exception 'student_only'; end if;
  if public.campus_account_type_on(v_profile, public.campus_shanghai_today()) is distinct from 'student' then raise exception 'student_only'; end if;
  if exists (select 1 from public.campus_team_members m where m.profile_id = v_profile and m.role = 'team_leader' and m.active) then
    raise exception 'leader_account_transition';
  end if;
  select t.* into v_team
    from public.campus_teams t
   where not t.hidden and (
     t.team_code = v_code or exists (
       select 1 from public.campus_team_code_aliases a where a.legacy_code = v_code and a.team_id = t.id
     )
   )
   order by (t.team_code = v_code) desc
   limit 1;
  if v_team.id is null then raise exception 'team_code_invalid'; end if;
  if exists (select 1 from public.campus_team_members m where m.profile_id = v_profile and m.role = 'student' and m.active) then
    raise exception 'already_in_team';
  end if;
  insert into public.campus_team_members(team_id, profile_id, role) values (v_team.id, v_profile, 'student');
  return jsonb_build_object('team_id', v_team.id, 'team_name', v_team.name, 'team_code', v_team.team_code);
end $$;

-- 教师使用一个邀请码一次加入其绑定的全部在用团队，并在统计基线已过时当天生效。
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
  v_added uuid[] := '{}'::uuid[];
  v_team uuid;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  perform 1 from auth.users u where u.id::text = v_uid for update;
  if not found then raise exception 'not_authenticated'; end if;
  if char_length(v_name) < 1 or char_length(v_name) > 80 then raise exception 'name_invalid'; end if;
  select a.locked_until into v_locked_until from public.campus_invite_attempts a where a.auth_uid = v_uid for update;
  if v_locked_until > now() then return jsonb_build_object('error', 'invite_rate_limited', 'retry_after', v_locked_until); end if;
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
  if not v_profile.active then raise exception 'account_disabled'; end if;

  if v_inv.invite_type = 'teacher' then
    if coalesce(cardinality(v_ids), 0) = 0 then raise exception 'team_not_found'; end if;
    if exists (select 1 from unnest(v_ids) x where not exists (
      select 1 from public.campus_teams t where t.id = x and not t.hidden
    )) then raise exception 'team_not_found'; end if;
    if p_team_id is not null and not (p_team_id = any(v_ids)) then raise exception 'team_not_in_invite'; end if;
    for v_team in select distinct x from unnest(v_ids) x order by x loop
      perform 1 from public.campus_teams where id = v_team and not hidden for share;
      if not found then raise exception 'team_not_found'; end if;
      if not exists (select 1 from public.campus_team_members m where m.profile_id = v_profile.id and m.team_id = v_team and m.active) then
        insert into public.campus_team_members(team_id, profile_id, role) values (v_team, v_profile.id, 'teacher')
        on conflict (team_id, profile_id) do update
          set role = 'teacher', active = true, joined_at = now(), left_at = null;
        v_added := array_append(v_added, v_team);
      end if;
    end loop;
    if cardinality(v_added) = 0 then raise exception 'already_in_team'; end if;
    if public.campus_history_baseline() <= public.campus_shanghai_today() then
      update public.campus_membership_periods
         set effective_from = public.campus_shanghai_today()
       where kind = 'team' and team_id = any(v_added) and profile_id = v_profile.id
         and role = 'teacher' and effective_to is null and effective_from > public.campus_shanghai_today();
    end if;
  end if;
  update public.campus_invite_codes set used_count = used_count + 1 where id = v_inv.id;
  delete from public.campus_invite_attempts where auth_uid = v_uid;
  return jsonb_build_object('profile_id', v_profile.id, 'account_type', v_profile.account_type,
    'team_id', case when v_inv.invite_type = 'teacher' then v_ids[1] else null end,
    'team_ids', case when v_inv.invite_type = 'teacher' then to_jsonb(v_ids) else '[]'::jsonb end,
    'created_profile', v_new, 'used_count', v_inv.used_count + 1);
end $$;

-- 只允许系统管理员删除已撤销码；未撤销码与任何现有账号/成员关系均不触碰。
create or replace function public.campus_delete_revoked_invite(p_invite_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_code text;
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  select code into v_code from public.campus_invite_codes
   where id = p_invite_id and revoked_at is not null for update;
  if v_code is null then
    if exists (select 1 from public.campus_invite_codes where id = p_invite_id) then raise exception 'invite_not_revoked'; end if;
    raise exception 'invite_not_found';
  end if;
  insert into public.campus_retired_invite_codes(code) values (v_code) on conflict do nothing;
  delete from public.campus_invite_codes where id = p_invite_id;
  return jsonb_build_object('status', 'deleted');
end $$;

revoke all on function public.campus_new_code(text) from public, anon, authenticated;
revoke all on function public.campus_lookup_team_code(text) from public, anon;
revoke all on function public.campus_join_team(text) from public, anon;
revoke all on function public.campus_register_with_invite(text, text, uuid) from public, anon;
revoke all on function public.campus_issue_invite(text, integer, uuid, timestamptz, uuid[]) from public, anon;
revoke all on function public.campus_delete_revoked_invite(uuid) from public, anon;
grant execute on function public.campus_issue_invite(text, integer, uuid, timestamptz, uuid[]) to authenticated;
grant execute on function public.campus_delete_revoked_invite(uuid) to authenticated;
grant execute on function public.campus_lookup_team_code(text) to authenticated;
grant execute on function public.campus_join_team(text) to authenticated;
grant execute on function public.campus_register_with_invite(text, text, uuid) to authenticated;

notify pgrst, 'reload schema';

commit;
