-- 小事打卡 · 第 19 步：成员目录、账号管理、邀请码规则与负责人范围
-- 前置：08–18 已执行。本文件只增加字段、替换受影响函数和权限；不删除业务数据。
-- 本文件尚未执行线上库；先在离线 PostgreSQL 测试通过，再按执行单安装。

begin;

alter table public.campus_teams
  add column if not exists student_staff_visible boolean not null default false;

create or replace function public.campus_admin_set_member_visibility(
  p_team_id uuid, p_visible boolean
) returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp
as $$
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  update public.campus_teams
     set student_staff_visible = coalesce(p_visible, false), updated_at = now()
   where id = p_team_id;
  if not found then raise exception 'team_not_found'; end if;
  return jsonb_build_object('team_id', p_team_id, 'student_staff_visible', coalesce(p_visible, false));
end $$;

-- 学生默认只能看到学生；管理员、老师、负责人可以看到完整团队名单。
create or replace function public.campus_team_member_directory(
  p_team_id uuid, p_date date default null
) returns table(profile_id uuid, display_name text, role public.campus_member_role, class_id uuid)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_me uuid := public.campus_my_profile_id();
  v_today date := public.campus_shanghai_today();
  v_date date := coalesce(p_date, v_today);
  v_manager boolean := public.campus_is_system_admin() or public.campus_can_manage_team(p_team_id);
  v_show_staff boolean;
begin
  if p_team_id is null then raise exception 'team_required'; end if;
  if v_date > v_today then raise exception 'date_out_of_scope'; end if;
  if not v_manager and v_date < v_today - 1 then raise exception 'date_out_of_scope'; end if;
  if not exists (select 1 from public.campus_teams t where t.id = p_team_id and not t.hidden) then
    raise exception 'team_access_denied';
  end if;
  if not v_manager and public.campus_team_role_on(p_team_id, v_me, v_today) is null then
    raise exception 'team_access_denied';
  end if;
  select coalesce(t.student_staff_visible, false) into v_show_staff
    from public.campus_teams t where t.id = p_team_id;
  return query
    select m.profile_id, m.display_name, m.role,
           public.campus_class_id_on(p_team_id, m.profile_id, v_date)
      from public.campus_team_members_on(p_team_id, v_date) m
     where v_manager or v_show_staff or m.role = 'student'
     order by (m.role = 'student') desc, m.display_name, m.profile_id;
end $$;

-- 学生加入当天即可进入团队任务与上下文；负责人仍由历史规则次日生效。
create or replace function public.campus_team_member_count(
  p_team_id uuid, p_date date default null
) returns integer
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_me uuid := public.campus_my_profile_id();
  v_today date := public.campus_shanghai_today();
  v_date date := coalesce(p_date, v_today);
  v_manager boolean := public.campus_is_system_admin() or public.campus_can_manage_team(p_team_id);
  v_count integer;
begin
  if p_team_id is null then raise exception 'team_required'; end if;
  if v_date > v_today or (not v_manager and v_date < v_today - 1) then raise exception 'date_out_of_scope'; end if;
  if not exists (select 1 from public.campus_teams t where t.id=p_team_id and not t.hidden) then raise exception 'team_access_denied'; end if;
  if not v_manager and public.campus_team_role_on(p_team_id,v_me,v_today) is null then raise exception 'team_access_denied'; end if;
  select count(*)::integer into v_count from public.campus_team_members_on(p_team_id,v_date);
  return coalesce(v_count,0);
end $$;

create or replace function public.campus_join_team(p_code text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_profile uuid := public.campus_my_profile_id();
  v_uid text := public.campus_jwt_uid();
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_team public.campus_teams%rowtype;
  v_today date := public.campus_shanghai_today();
begin
  if v_profile is null then raise exception 'not_registered'; end if;
  if v_uid is not null then perform 1 from auth.users u where u.id::text = v_uid for update; end if;
  perform 1 from public.campus_profiles p where p.id = v_profile for update;
  if not exists (select 1 from public.campus_profiles p
                  where p.id = v_profile and p.active and p.account_type = 'student') then
    raise exception 'student_only';
  end if;
  if public.campus_account_type_on(v_profile, v_today) is distinct from 'student' then
    raise exception 'student_only';
  end if;
  if exists (select 1 from public.campus_team_members m
              where m.profile_id = v_profile and m.role = 'team_leader' and m.active) then
    raise exception 'leader_account_transition';
  end if;
  select t.* into v_team from public.campus_teams t
   where not t.hidden and (t.team_code = v_code or exists (
     select 1 from public.campus_team_code_aliases a where a.legacy_code = v_code and a.team_id = t.id))
   order by (t.team_code = v_code) desc limit 1;
  if v_team.id is null then raise exception 'team_code_invalid'; end if;
  if exists (select 1 from public.campus_team_members m
              where m.profile_id = v_profile and m.role = 'student' and m.active) then
    raise exception 'already_in_team';
  end if;
  insert into public.campus_team_members(team_id, profile_id, role)
  values (v_team.id, v_profile, 'student');
  if public.campus_history_baseline() <= v_today then
    update public.campus_membership_periods
       set effective_from = v_today, source = 'campus_join_team:today', updated_at = now()
     where kind = 'team' and team_id = v_team.id and profile_id = v_profile
       and role = 'student' and effective_to is null and effective_from > v_today;
  end if;
  return jsonb_build_object('team_id', v_team.id, 'team_name', v_team.name, 'team_code', v_team.team_code);
end $$;

create or replace function public.campus_team_context(
  p_team_id uuid, p_date date default null
) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_profile uuid := public.campus_my_profile_id();
  v_admin boolean := public.campus_is_system_admin();
  v_today date := public.campus_shanghai_today();
  v_date date := coalesce(p_date, v_today);
  v_manager boolean; v_show_staff boolean;
  v_members jsonb := '[]'::jsonb; v_classes jsonb := '[]'::jsonb;
begin
  if p_team_id is null then raise exception 'team_required'; end if;
  if v_date > v_today then raise exception 'date_out_of_scope'; end if;
  if not v_admin and v_date < v_today - 1 then raise exception 'date_out_of_scope'; end if;
  if not v_admin and not exists (select 1 from public.campus_teams t
                                  where t.id = p_team_id and not t.hidden) then
    raise exception 'team_access_denied';
  end if;
  v_manager := v_admin or public.campus_can_manage_team(p_team_id);
  if not v_manager and public.campus_team_role_on(p_team_id, v_profile, v_today) is null then
    raise exception 'team_access_denied';
  end if;
  select coalesce(t.student_staff_visible, false) into v_show_staff
    from public.campus_teams t where t.id = p_team_id;
  select coalesce(jsonb_agg(jsonb_build_object(
      'profile_id', m.profile_id, 'display_name', m.display_name, 'role', m.role,
      'class_id', public.campus_class_id_on(p_team_id, m.profile_id, v_date)
    ) order by (m.role = 'student') desc, m.display_name, m.profile_id), '[]'::jsonb)
    into v_members from public.campus_team_members_on(p_team_id, v_date) m
   where v_manager or v_show_staff or m.role = 'student';
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', c.id, 'name', c.name, 'class_code', c.class_code
    ) order by c.name, c.id), '[]'::jsonb)
    into v_classes from public.campus_classes c
   where c.team_id = p_team_id and c.active;
  return jsonb_build_object('team_id', p_team_id, 'members', v_members, 'classes', v_classes);
end $$;

create or replace function public.campus_admin_teams()
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare v_today date := public.campus_shanghai_today();
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'id', t.id, 'name', t.name, 'team_code', t.team_code, 'hidden', t.hidden,
    'created_at', t.created_at, 'leader_profile_id', t.leader_profile_id,
    'student_staff_visible', coalesce(t.student_staff_visible, false),
    'leaders', coalesce((select jsonb_agg(jsonb_build_object(
      'profile_id', m.profile_id, 'display_name', p.display_name,
      'pending', (m.joined_at at time zone 'Asia/Shanghai')::date > v_today)
      order by p.display_name, m.profile_id)
      from public.campus_team_members m join public.campus_profiles p on p.id=m.profile_id
      where m.team_id=t.id and m.role='team_leader' and m.active), '[]'::jsonb),
    'leader_count', (select count(*)::int from public.campus_team_members m
      where m.team_id=t.id and m.role='team_leader' and m.active),
    'pending_leader_count', (select count(*)::int from public.campus_team_members m
      where m.team_id=t.id and m.role='team_leader' and m.active
        and (m.joined_at at time zone 'Asia/Shanghai')::date > v_today)
  ) order by t.name,t.id), '[]'::jsonb) from public.campus_teams t);
end $$;

create or replace function public.campus_admin_team_overview()
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare v_today date := public.campus_shanghai_today();
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'id',t.id,'name',t.name,'team_code',t.team_code,'hidden',t.hidden,
    'student_staff_visible',coalesce(t.student_staff_visible,false),
    'leader_count',(select count(*)::int from public.campus_team_members m where m.team_id=t.id and m.role='team_leader' and m.active),
    'current_leader_count',(select count(*)::int from public.campus_team_members m where m.team_id=t.id and m.role='team_leader' and m.active and (m.joined_at at time zone 'Asia/Shanghai')::date<=v_today),
    'student_count',(select count(*)::int from public.campus_team_members m where m.team_id=t.id and m.role='student' and m.active),
    'teacher_count',(select count(*)::int from public.campus_team_members m where m.team_id=t.id and m.role='teacher' and m.active),
    'leader_names',coalesce((select jsonb_agg(p.display_name order by p.display_name) from public.campus_team_members m join public.campus_profiles p on p.id=m.profile_id where m.team_id=t.id and m.role='team_leader' and m.active),'[]'::jsonb)
  ) order by t.name,t.id),'[]'::jsonb) from public.campus_teams t);
end $$;

create or replace function public.campus_admin_account_directory(
  p_search text default null, p_team_id uuid default null, p_class_id uuid default null
) returns table(profile_id uuid, display_name text, login_name text,
  account_type public.campus_account_type, must_change_password boolean,
  team_id uuid, team_name text, team_code text, class_id uuid, class_name text)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  return query select p.id,p.display_name,p.login_name,
    public.campus_account_type_on(p.id,public.campus_shanghai_today()),p.must_change_password,
    tm.team_id,t.name,t.team_code,cm.class_id,c.name
    from public.campus_profiles p
    left join public.campus_team_members tm on tm.profile_id=p.id and tm.active
    left join public.campus_teams t on t.id=tm.team_id
    left join public.campus_class_members cm on cm.profile_id=p.id and cm.active
    left join public.campus_classes c on c.id=cm.class_id
   where (nullif(btrim(coalesce(p_search,'')),'') is null
      or p.display_name ilike '%'||btrim(p_search)||'%'
      or coalesce(p.login_name,'') ilike '%'||btrim(p_search)||'%')
     and (p_team_id is null or tm.team_id=p_team_id)
     and (p_class_id is null or cm.class_id=p_class_id)
   order by p.display_name,p.id,t.name,c.name;
end $$;

create or replace function public.campus_admin_reset_password(p_profile_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = public, extensions, pg_temp
as $$
declare v_uid text; v_pw text := substring(encode(gen_random_bytes(12),'hex') from 1 for 12);
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  select auth_uid into v_uid from public.campus_profiles where id=p_profile_id for update;
  if v_uid is null then raise exception 'profile_not_found'; end if;
  update auth.users set encrypted_password=crypt(v_pw,gen_salt('bf')),updated_at=now() where id::text=v_uid;
  if not found then raise exception 'auth_user_not_found'; end if;
  update public.campus_profiles set must_change_password=true,updated_at=now() where id=p_profile_id;
  return jsonb_build_object('profile_id',p_profile_id,'temporary_password',v_pw);
end $$;

-- 邀请码：教师自动绑定全部在用团队；负责人必须选且只能绑定一个在用团队。
alter table public.campus_invite_codes drop constraint if exists campus_invite_codes_check1;
alter table public.campus_invite_codes add constraint campus_invite_codes_check1 check (
  (invite_type='student' and team_id is null and cardinality(coalesce(team_ids,'{}'::uuid[]))=0)
  or (invite_type='teacher' and team_id is not null)
  or (invite_type='team_leader' and team_id is null and cardinality(coalesce(team_ids,'{}'::uuid[]))=0)
  or (invite_type='team_leader' and team_id is not null and cardinality(coalesce(team_ids,'{}'::uuid[]))=1)
);

drop function if exists public.campus_issue_invite(text,integer,uuid,timestamptz,uuid[]);
create or replace function public.campus_issue_invite(
  p_type text,p_max_uses integer,p_team_id uuid default null,
  p_expires_at timestamptz default null,p_team_ids uuid[] default null
) returns jsonb language plpgsql volatile security definer set search_path=public,pg_temp
as $$
declare v_type public.campus_invite_type; v_code text; v_id uuid;
  v_ids uuid[]:='{}'::uuid[]; v_team uuid;
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  if p_max_uses is null or p_max_uses<1 then raise exception 'invalid_max_uses'; end if;
  begin v_type:=p_type::public.campus_invite_type; exception when others then raise exception 'invalid_invite_type'; end;
  if v_type='teacher' then
    select array_agg(t.id order by t.name,t.id) into v_ids from public.campus_teams t where not t.hidden;
    if coalesce(cardinality(v_ids),0)=0 then raise exception 'team_not_found'; end if;
    v_team:=v_ids[1];
  elsif v_type='team_leader' then
    v_team:=coalesce(p_team_id,case when cardinality(p_team_ids)=1 then p_team_ids[1] end);
    if v_team is null then raise exception 'team_required'; end if;
    perform 1 from public.campus_teams t where t.id=v_team and not t.hidden for update;
    if not found then raise exception 'team_not_found'; end if;
    if exists(select 1 from public.campus_team_members m where m.team_id=v_team and m.role='team_leader' and m.active) then raise exception 'team_has_leader'; end if;
    v_ids:=array[v_team];
  else
    if p_team_id is not null or coalesce(cardinality(p_team_ids),0)>0 then raise exception 'invite_scope_invalid'; end if;
  end if;
  if p_expires_at is not null and p_expires_at<=now() then raise exception 'expiry_in_past'; end if;
  v_code:=public.campus_new_code('invite');
  insert into public.campus_invite_codes(code,invite_type,team_id,team_ids,max_uses,expires_at,created_by)
  values(v_code,v_type,v_team,v_ids,p_max_uses,p_expires_at,public.campus_jwt_uid()) returning id into v_id;
  return jsonb_build_object('id',v_id,'code',v_code,'type',v_type,'team_id',v_team,'team_ids',v_ids,'max_uses',p_max_uses,'used_count',0,'expires_at',p_expires_at);
end $$;

drop function if exists public.campus_register_with_invite(text,text,uuid);
create or replace function public.campus_register_with_invite(
  p_code text,p_full_name text,p_team_id uuid default null
) returns jsonb language plpgsql volatile security definer set search_path=public,pg_temp
as $$
declare v_uid text:=public.campus_jwt_uid(); v_inv public.campus_invite_codes%rowtype;
  v_profile public.campus_profiles%rowtype; v_code text:=upper(btrim(coalesce(p_code,'')));
  v_name text:=btrim(coalesce(p_full_name,'')); v_ids uuid[]; v_team uuid;
  v_added uuid[]:='{}'::uuid[]; v_new boolean:=false; v_locked_until timestamptz;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  perform 1 from auth.users u where u.id::text=v_uid for update;
  if not found then raise exception 'not_authenticated'; end if;
  if char_length(v_name)<1 or char_length(v_name)>80 then raise exception 'name_invalid'; end if;
  select a.locked_until into v_locked_until from public.campus_invite_attempts a where a.auth_uid=v_uid for update;
  if v_locked_until>now() then return jsonb_build_object('error','invite_rate_limited','retry_after',v_locked_until); end if;
  select * into v_inv from public.campus_invite_codes where code=v_code for update;
  if v_inv.id is null or v_inv.revoked_at is not null or (v_inv.expires_at is not null and v_inv.expires_at<=now()) or v_inv.used_count>=v_inv.max_uses then
    v_locked_until:=public.campus_record_invite_failure(v_uid);
    return jsonb_build_object('error',case when v_locked_until>now() then 'invite_rate_limited' else 'invite_invalid' end,'retry_after',v_locked_until);
  end if;
  v_ids:=coalesce(nullif(v_inv.team_ids,'{}'::uuid[]),case when v_inv.team_id is null then '{}'::uuid[] else array[v_inv.team_id] end);
  select * into v_profile from public.campus_profiles where auth_uid=v_uid for update;
  if v_profile.id is null then
    insert into public.campus_profiles(auth_uid,display_name,account_type) values(v_uid,v_name,v_inv.invite_type::text::public.campus_account_type) returning * into v_profile; v_new:=true;
  elsif v_profile.account_type::text<>v_inv.invite_type::text then raise exception 'account_role_mismatch';
  elsif v_inv.invite_type<>'teacher' then raise exception 'already_registered'; end if;
  if not v_profile.active then raise exception 'account_disabled'; end if;
  if v_inv.invite_type='teacher' then
    if coalesce(cardinality(v_ids),0)=0 then raise exception 'team_not_found'; end if;
    if exists(select 1 from unnest(v_ids) x where not exists(select 1 from public.campus_teams t where t.id=x and not t.hidden)) then raise exception 'team_not_found'; end if;
    for v_team in select x from unnest(v_ids) x order by x loop
      if not exists(select 1 from public.campus_team_members m where m.profile_id=v_profile.id and m.team_id=v_team and m.active) then
        insert into public.campus_team_members(team_id,profile_id,role) values(v_team,v_profile.id,'teacher') on conflict(team_id,profile_id) do update set active=true,role='teacher',joined_at=now(),left_at=null;
        v_added:=array_append(v_added,v_team);
      end if;
    end loop;
    if coalesce(cardinality(v_added),0)=0 then raise exception 'already_in_team'; end if;
    if public.campus_history_baseline()<=public.campus_shanghai_today() then
      update public.campus_membership_periods set effective_from=public.campus_shanghai_today(),source='campus_register_with_invite:today',updated_at=now()
       where kind='team' and team_id=any(v_added) and profile_id=v_profile.id and role='teacher' and effective_to is null and effective_from>public.campus_shanghai_today();
    end if;
  elsif v_inv.invite_type='team_leader' then
    v_team:=coalesce(p_team_id,v_ids[1]);
    if coalesce(cardinality(v_ids),0)=0 and v_inv.team_id is null then
      -- 历史负责人邀请码原本允许注册后自行创建团队，继续兼容该类型旧码。
      null;
    else
      if v_team is null or not(v_team=any(v_ids)) then raise exception 'team_not_in_invite'; end if;
      perform 1 from public.campus_teams t where t.id=v_team and not t.hidden for update;
      if not found then raise exception 'team_not_found'; end if;
      if exists(select 1 from public.campus_team_members m where m.team_id=v_team and m.role='team_leader' and m.active) then raise exception 'team_has_leader'; end if;
      insert into public.campus_team_members(team_id,profile_id,role,joined_at)
      values(v_team,v_profile.id,'team_leader',((public.campus_shanghai_today()+1)::timestamp at time zone 'Asia/Shanghai'))
      on conflict(team_id,profile_id) do update set active=true,role='team_leader',joined_at=excluded.joined_at,left_at=null;
      update public.campus_teams set leader_profile_id=v_profile.id,updated_at=now() where id=v_team;
    end if;
  end if;
  update public.campus_invite_codes set used_count=used_count+1 where id=v_inv.id;
  delete from public.campus_invite_attempts where auth_uid=v_uid;
  return jsonb_build_object('profile_id',v_profile.id,'account_type',v_profile.account_type,
    'team_ids',case when v_inv.invite_type='teacher' then to_jsonb(v_ids) when v_inv.invite_type='team_leader' and v_team is not null then jsonb_build_array(v_team) else '[]'::jsonb end,
    'created_profile',v_new,'used_count',v_inv.used_count+1);
end $$;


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
  v_scope public.campus_task_scope;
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
  v_existed boolean := p_plan_id is not null;
  v_old_plan public.campus_task_plans%rowtype;
  v_today date := public.campus_shanghai_today();
  v_effective date;
  v_has_history boolean := false;
  v_started boolean := false;
begin
  if not public.campus_can_manage_team(p_team_id) then raise exception 'team_manager_required'; end if;
  if char_length(v_name) < 1 or char_length(v_name) > 120 then raise exception 'task_title_invalid'; end if;
  begin v_scope := p_scope::public.campus_task_scope;
  exception when others then raise exception 'task_scope_invalid'; end;
  if public.campus_account_type_on(v_profile, public.campus_shanghai_today()) = 'team_leader'
     and v_scope <> 'team'::public.campus_task_scope then
    raise exception 'leader_team_scope_only';
  end if;
  if p_items is null or jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'task_items_required';
  end if;
  if jsonb_array_length(p_items) < 1 then raise exception 'task_items_required'; end if;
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
    values (p_team_id, v_name, v_scope, p_class_id, coalesce(p_starts_on, v_today), v_profile)
    returning id into v_plan_id;
  else
    select * into v_old_plan
      from public.campus_task_plans
     where id = v_plan_id and team_id = p_team_id and state = 'active'
     for update;
    if v_old_plan.id is null then raise exception 'task_plan_not_editable'; end if;

    -- 是否“已开始”只能看历史已生效版本（effective_on <= 今天 且 starts_on <= 今天）。
    -- 不能看现表 starts_on：第一次把开始日改到未来就会覆盖该列，第二次编辑会误判为
    -- “尚未开始”并删掉今天的版本。若安装/迁移缺失任何版本，则用本次更新前的现表
    -- starts_on 作安全回退，并先补一份今天的旧快照，避免今天被提前覆盖。
    select exists (
      select 1 from public.campus_task_plan_versions v where v.task_plan_id = v_plan_id
    ) into v_has_history;
    if v_has_history then
      select exists (
        select 1 from public.campus_task_plan_versions v
         where v.task_plan_id = v_plan_id
           and v.effective_on <= v_today
           and v.starts_on <= v_today
      ) into v_started;
    else
      v_started := v_old_plan.starts_on <= v_today;
      if v_started then
        perform public.campus_capture_task_version(v_plan_id, v_today, 'pre-edit-baseline');
      end if;
    end if;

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

  if not v_existed then
    v_effective := coalesce(p_starts_on, v_today);
  elsif v_started then
    -- 已开始的计划：今天仍用旧版本，次日 00:00 才使用本次修改。
    -- 今天的历史版本必须保留；重复编辑只合并次日待生效版。
    v_effective := v_today + 1;
  else
    -- 尚未开始的计划：直接更新待生效版本。先清理旧开始日的待生效/占位版本，
    -- 避免改开始日期后留下一个永远不会生效的幽灵版本。
    delete from public.campus_task_plan_versions
     where task_plan_id = v_plan_id and effective_on >= v_today;
    v_effective := greatest(coalesce(p_starts_on, v_old_plan.starts_on), v_today);
  end if;

  perform public.campus_capture_task_version(
    v_plan_id, v_effective, case when v_existed then 'edit' else 'create' end
  );

  return jsonb_build_object(
    'task_plan_id', v_plan_id,
    'task_item_ids', to_jsonb(v_items_out),
    'effective_on', v_effective,
    'pending', v_effective > v_today
  );
end $$;


revoke all on function public.campus_admin_set_member_visibility(uuid,boolean) from public,anon;
revoke all on function public.campus_team_member_directory(uuid,date) from public,anon;
revoke all on function public.campus_team_member_count(uuid,date) from public,anon;
revoke all on function public.campus_admin_account_directory(text,uuid,uuid) from public,anon;
revoke all on function public.campus_admin_reset_password(uuid) from public,anon;
revoke all on function public.campus_admin_teams() from public,anon;
revoke all on function public.campus_admin_team_overview() from public,anon;
revoke all on function public.campus_issue_invite(text,integer,uuid,timestamptz,uuid[]) from public,anon;
revoke all on function public.campus_register_with_invite(text,text,uuid) from public,anon;
revoke all on function public.campus_join_team(text) from public,anon;
revoke all on function public.campus_team_context(uuid,date) from public,anon;
grant execute on function public.campus_admin_set_member_visibility(uuid,boolean) to authenticated;
grant execute on function public.campus_team_member_directory(uuid,date) to authenticated;
grant execute on function public.campus_team_member_count(uuid,date) to authenticated;
grant execute on function public.campus_admin_account_directory(text,uuid,uuid) to authenticated;
grant execute on function public.campus_admin_reset_password(uuid) to authenticated;
grant execute on function public.campus_admin_teams() to authenticated;
grant execute on function public.campus_admin_team_overview() to authenticated;
grant execute on function public.campus_issue_invite(text,integer,uuid,timestamptz,uuid[]) to authenticated;
grant execute on function public.campus_register_with_invite(text,text,uuid) to authenticated;
grant execute on function public.campus_join_team(text) to authenticated;
grant execute on function public.campus_team_context(uuid,date) to authenticated;

notify pgrst, 'reload schema';
commit;
