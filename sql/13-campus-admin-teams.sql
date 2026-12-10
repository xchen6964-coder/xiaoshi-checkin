-- 校园版增量 13：系统管理员新建团队、按已注册邮箱授权负责人。
-- 前置：08、09、12 已执行；必须在 12 之后执行。
-- 幂等：可重复执行；不重置 SQL-12 基线、历史版本、成员周期或既有团队。
-- 边界：不建存储桶、不上传/清理照片、不执行 11；不修改 01–07；不授予系统管理员。
--
-- 本轮确认口径（2026-12-10，Codex 复核修复版）：
--   1. 管理员可新建团队；负责人可为空，列表显示“待指定负责人”。
--   2. 管理员可按完整邮箱精确查已注册账号，确认后授权；不开放账号列表。
--   3. 同一团队可有多名负责人；一名负责人同时最多负责一个在用团队。
--   4. 学生/老师转负责人时，旧团队与班级关系按上海时间次日 00:00 关闭；
--      今天仍按原身份使用，历史统计不变；新角色次日生效。
--   5. 已建空团队授首位负责人按次日生效；没有原校园身份的账号随新团队创建即可管理。
--   6. leader_profile_id 仅作团队主负责人标记，不再作为即时权限来源。
--   7. 授权必须提交核对时的稳定 Auth UID、profile 与确认指纹；服务端在锁后重算，
--      邮箱换 UID、资料/关系变化或跨日都整笔拒绝并回滚。指纹是 jsonb 确认内容的 md5
--      一致性校验值，不是安全令牌，也不采信客户端自报的资格判断。
--   8. 同团队学生/老师升级负责人，旧周期保留到生效日前一天，新负责人周期从次日另开；
--      仅同角色退出重入沿用 SQL-12 的复用行为。

begin;

-- ---------- 1. 空团队：负责人指针允许为空 ----------
alter table public.campus_teams
  alter column leader_profile_id drop not null;

-- 旧签名的管理员入口先移除，避免新增参数后留下可调用的旧重载。
drop function if exists public.campus_admin_apply_leader(uuid, text, text, uuid, text);
drop function if exists public.campus_admin_create_team(text, text);
drop function if exists public.campus_admin_authorize_leader(uuid, text, text, uuid);
drop function if exists public.campus_admin_lookup_account(text, uuid);

-- ---------- 2. 按日期的账号身份版本 ----------
-- 不直接改 campus_profiles.account_type：老师/学生今天仍按原身份，次日才生效。
create table if not exists public.campus_profile_identity_periods (
  id              uuid primary key default gen_random_uuid(),
  profile_id      uuid not null references public.campus_profiles(id) on delete restrict,
  account_type    public.campus_account_type not null,
  effective_from  date not null,
  effective_to    date,
  source          text not null default 'admin_grant',
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  check (effective_to is null or effective_to > effective_from)
);
create index if not exists campus_profile_identity_profile_idx
  on public.campus_profile_identity_periods (profile_id, effective_from desc);
create unique index if not exists campus_profile_identity_profile_from_idx
  on public.campus_profile_identity_periods (profile_id, effective_from);
create unique index if not exists campus_one_open_identity_period_idx
  on public.campus_profile_identity_periods (profile_id)
  where effective_to is null;

create or replace function public.campus_account_type_on(
  p_profile_id uuid,
  p_date date default null
) returns public.campus_account_type
language sql stable security definer set search_path = public, pg_temp
as $$
  select coalesce(
    (
      select x.account_type
        from public.campus_profile_identity_periods x
       where x.profile_id = p_profile_id
         and x.effective_from <= coalesce(p_date, public.campus_shanghai_today())
         and (x.effective_to is null or x.effective_to > coalesce(p_date, public.campus_shanghai_today()))
       order by x.effective_from desc
       limit 1
    ),
    (select p.account_type from public.campus_profiles p where p.id = p_profile_id)
  )
$$;

-- ---------- 3. 管理员精确查账号 ----------
-- 只按完整邮箱查一行；不返回密码、token、账号列表或 auth.users 其他字段。
create or replace function public.campus_admin_find_auth(p_email text)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_count integer;
  v_uid text;
  v_found_email text;
  v_meta jsonb;
  v_banned timestamptz;
  v_confirmed timestamptz;
begin
  if v_email = '' or char_length(v_email) > 254 or position('@' in v_email) = 0 then
    return jsonb_build_object('found', false, 'reason', 'invalid_email', 'email', v_email);
  end if;
  select count(*) into v_count from auth.users u where lower(u.email) = v_email;
  if v_count = 0 then
    return jsonb_build_object('found', false, 'reason', 'account_not_found', 'email', v_email);
  end if;
  if v_count > 1 then
    return jsonb_build_object('found', false, 'reason', 'account_ambiguous', 'email', v_email);
  end if;

  select u.id::text, lower(u.email), u.raw_user_meta_data, u.banned_until, u.email_confirmed_at
    into v_uid, v_found_email, v_meta, v_banned, v_confirmed
    from auth.users u
   where lower(u.email) = v_email
   limit 1;

  return jsonb_build_object(
    'found', true,
    'email', v_found_email,
    'auth_uid', v_uid,
    'display_name', left(coalesce(
      nullif(btrim(coalesce(v_meta->>'full_name', '')), ''),
      nullif(split_part(v_found_email, '@', 1), ''),
      '负责人'
    ), 80),
    'auth_status', case
      when v_banned is not null and v_banned > now() then 'banned'
      when v_confirmed is null then 'unconfirmed'
      else 'active'
    end
  );
end $$;

-- ---------- 3b. 服务端确认预览与一致性指纹 ----------
-- 所有资格、身份、当前/待生效团队与班级关系、目标团队和生效方式都由这里统一计算。
-- campus_admin_lookup_account 返回它；campus_admin_apply_leader 加锁后重算并比对。
-- fingerprint = md5(confirm 的规范 jsonb 文本)，只用于发现“核对后资料变了”，
-- 不能当权限凭证，服务端不会直接相信客户端传来的资格字段。
create or replace function public.campus_admin_preview(
  p_email text,
  p_target_team_id uuid,
  p_target_team_name text,
  p_target_team_code text,
  p_target_team_hidden boolean,
  p_mode text
) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_today date := public.campus_shanghai_today();
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_auth jsonb;
  v_uid text;
  v_profile public.campus_profiles%rowtype;
  v_current_type public.campus_account_type;
  v_memberships jsonb := '[]'::jsonb;
  v_classes jsonb := '[]'::jsonb;
  v_active_leader jsonb;
  v_active_class_count integer := 0;
  v_target_leader boolean := false;
  v_target_hidden boolean := coalesce(p_target_team_hidden, false);
  v_eligible boolean := true;
  v_reason text;
  v_effect_mode text;
  v_effective date;
  v_changes jsonb := '[]'::jsonb;
  v_profile_json jsonb;
  v_payload jsonb;
  v_fingerprint text;
begin
  if p_mode not in ('create', 'grant') then raise exception 'invalid_grant_mode'; end if;

  v_auth := public.campus_admin_find_auth(v_email);
  if (v_auth->>'found')::boolean is not true then
    return v_auth || jsonb_build_object('eligible', false, 'mode', p_mode);
  end if;
  v_uid := v_auth->>'auth_uid';

  select * into v_profile from public.campus_profiles p where p.auth_uid = v_uid;
  if v_profile.id is not null then
    v_current_type := public.campus_account_type_on(v_profile.id, v_today);
    select count(*) into v_active_class_count
      from public.campus_class_members cm
     where cm.profile_id = v_profile.id and cm.active;
  end if;

  -- 目标团队：隐藏或已是本队负责人时不允许再授权。
  if p_target_team_id is not null then
    if v_target_hidden then
      v_eligible := false; v_reason := 'team_hidden';
    elsif v_profile.id is not null and (
      exists (
        select 1 from public.campus_membership_periods p
         where p.kind = 'team' and p.team_id = p_target_team_id and p.profile_id = v_profile.id
           and p.role = 'team_leader' and p.effective_to is null
      )
      or exists (
        select 1 from public.campus_team_members m
         where m.team_id = p_target_team_id and m.profile_id = v_profile.id
           and m.role = 'team_leader' and m.active
      )
    ) then
      v_target_leader := true;
      v_eligible := false; v_reason := 'already_leader';
    end if;
  end if;

  if v_profile.id is not null then
    -- 当前与待生效团队关系（周期优先；没有开放周期的成员行也纳入）。
    select coalesce(jsonb_agg(jsonb_build_object(
             'kind', 'team',
             'team_id', y.team_id,
             'team_name', y.team_name,
             'team_hidden', y.team_hidden,
             'role', y.role,
             'status', y.status,
             'effective_from', y.effective_from,
             'effective_to', y.effective_to
           ) order by y.team_id, y.effective_from, y.role), '[]'::jsonb)
      into v_memberships
      from (
        select distinct on (x.team_id) x.team_id, x.team_name, x.team_hidden, x.role,
               x.status, x.effective_from, x.effective_to
          from (
            select p.team_id, t.name as team_name, t.hidden as team_hidden, p.role,
                   case when p.effective_from > v_today then 'pending' else 'current' end as status,
                   p.effective_from, p.effective_to
              from public.campus_membership_periods p
              join public.campus_teams t on t.id = p.team_id
             where p.kind = 'team' and p.profile_id = v_profile.id
               and (p.effective_to is null or p.effective_to > v_today)
            union all
            select m.team_id, t.name, t.hidden, m.role,
                   case when (m.joined_at at time zone 'Asia/Shanghai')::date > v_today
                        then 'pending' else 'current' end,
                   (m.joined_at at time zone 'Asia/Shanghai')::date, null::date
              from public.campus_team_members m
              join public.campus_teams t on t.id = m.team_id
             where m.profile_id = v_profile.id and m.active
               and not exists (
                 select 1 from public.campus_membership_periods p2
                  where p2.kind = 'team' and p2.team_id = m.team_id
                    and p2.profile_id = m.profile_id and p2.effective_to is null
               )
          ) x
         order by x.team_id, x.effective_from desc, x.role
      ) y;

    -- 当前与待生效班级关系，确保确认指纹覆盖班级变化。
    select coalesce(jsonb_agg(jsonb_build_object(
             'kind', 'class',
             'class_id', y.class_id,
             'class_name', y.class_name,
             'team_id', y.team_id,
             'team_name', y.team_name,
             'team_hidden', y.team_hidden,
             'status', y.status,
             'effective_from', y.effective_from,
             'effective_to', y.effective_to
           ) order by y.team_id, y.class_id, y.effective_from), '[]'::jsonb)
      into v_classes
      from (
        select distinct on (x.class_id) x.class_id, x.class_name, x.team_id, x.team_name,
               x.team_hidden, x.status, x.effective_from, x.effective_to
          from (
            select p.class_id, c.name as class_name, c.team_id, t.name as team_name,
                   t.hidden as team_hidden,
                   case when p.effective_from > v_today then 'pending' else 'current' end as status,
                   p.effective_from, p.effective_to
              from public.campus_membership_periods p
              join public.campus_classes c on c.id = p.class_id
              join public.campus_teams t on t.id = c.team_id
             where p.kind = 'class' and p.profile_id = v_profile.id
               and (p.effective_to is null or p.effective_to > v_today)
            union all
            select cm.class_id, c.name, c.team_id, t.name, t.hidden,
                   case when (cm.joined_at at time zone 'Asia/Shanghai')::date > v_today
                        then 'pending' else 'current' end,
                   (cm.joined_at at time zone 'Asia/Shanghai')::date, null::date
              from public.campus_class_members cm
              join public.campus_classes c on c.id = cm.class_id
              join public.campus_teams t on t.id = c.team_id
             where cm.profile_id = v_profile.id and cm.active
               and not exists (
                 select 1 from public.campus_membership_periods p2
                  where p2.kind = 'class' and p2.class_id = cm.class_id
                    and p2.profile_id = cm.profile_id and p2.effective_to is null
               )
          ) x
         order by x.class_id, x.effective_from desc
      ) y;

    -- 另一在用（含待生效）团队的负责人冲突；隐藏团队不占用名额。
    select jsonb_build_object(
             'team_id', x.team_id, 'team_name', x.team_name,
             'effective_from', x.effective_from
           )
      into v_active_leader
      from (
        select p.team_id, t.name as team_name, p.effective_from
          from public.campus_membership_periods p
          join public.campus_teams t on t.id = p.team_id
         where p.kind = 'team' and p.profile_id = v_profile.id
           and p.role = 'team_leader' and p.effective_to is null
           and not t.hidden
           and (p_target_team_id is null or p.team_id <> p_target_team_id)
        union all
        select m.team_id, t.name, (m.joined_at at time zone 'Asia/Shanghai')::date
          from public.campus_team_members m
          join public.campus_teams t on t.id = m.team_id
         where m.profile_id = v_profile.id and m.role = 'team_leader' and m.active
           and not t.hidden
           and (p_target_team_id is null or m.team_id <> p_target_team_id)
           and not exists (
             select 1 from public.campus_membership_periods p2
              where p2.kind = 'team' and p2.team_id = m.team_id
                and p2.profile_id = m.profile_id and p2.role = 'team_leader'
                and p2.effective_to is null
           )
      ) x
     order by x.effective_from, x.team_id
     limit 1;

    if v_eligible and v_active_leader is not null then
      v_eligible := false; v_reason := 'leader_active_team_exists';
    end if;
  end if;

  -- Auth 与 profile 状态；target 冲突优先于账号状态，保持旧提示口径。
  if v_auth->>'auth_status' = 'banned' then
    v_eligible := false; v_reason := coalesce(v_reason, 'auth_disabled');
  elsif v_auth->>'auth_status' = 'unconfirmed' then
    v_eligible := false; v_reason := coalesce(v_reason, 'email_unconfirmed');
  elsif v_profile.id is not null and not v_profile.active then
    v_eligible := false; v_reason := coalesce(v_reason, 'account_disabled');
  end if;

  if p_target_team_id is not null and v_profile.id is not null and v_target_leader then
    v_eligible := false; v_reason := coalesce(v_reason, 'already_leader');
  end if;

  -- 新团队带首位负责人：没有原校园身份的账号可随创建即时管理；
  -- 学生/老师需要先关闭原关系，次日生效；已有团队授权一律次日生效。
  if p_mode = 'create' and (v_profile.id is null or v_current_type = 'team_leader') then
    v_effect_mode := 'immediate';
    v_effective := v_today;
  else
    v_effect_mode := 'next_day';
    v_effective := public.campus_period_effective_date();
  end if;

  if v_profile.id is null then
    v_changes := v_changes || jsonb_build_array('建立负责人资料');
  elsif v_current_type in ('student', 'teacher') then
    v_changes := v_changes || jsonb_build_array(
      format('身份由%s改为团队负责人', case v_current_type when 'student' then '学生' else '老师' end),
      '原校园团队、班级关系于生效日 00:00 关闭',
      '今天的任务、权限与历史统计仍按原身份'
    );
  end if;
  if v_memberships <> '[]'::jsonb then
    v_changes := v_changes || jsonb_build_array('已有关联记录保留在历史统计中');
  end if;
  v_changes := v_changes || jsonb_build_array('授予所选校园团队的任务、班级、成员与统计管理权限');

  if v_profile.id is not null then
    v_profile_json := jsonb_build_object(
      'id', v_profile.id,
      'display_name', v_profile.display_name,
      'base_account_type', v_profile.account_type,
      'account_type', v_current_type,
      'active', v_profile.active
    );
  end if;

  -- 确认内容：覆盖邮箱、UID、profile、有效身份与 active、全部当前/待生效团队与班级关系、
  -- 目标团队名称/代号/隐藏、上海当天、生效日期与模式。跨日或任一关系变化都会改变指纹。
  v_payload := jsonb_build_object(
    'email', v_auth->>'email',
    'auth_uid', v_uid,
    'profile_id', v_profile.id,
    'display_name', v_auth->>'display_name',
    'auth_status', v_auth->>'auth_status',
    'profile_active', v_profile.active,
    'base_account_type', v_profile.account_type,
    'account_type', v_current_type,
    'today', v_today,
    'mode', v_effect_mode,
    'effective_on', v_effective,
    'eligible', v_eligible,
    'reason', v_reason,
    'team_id', p_target_team_id,
    'team_name', p_target_team_name,
    'team_code', p_target_team_code,
    'team_hidden', v_target_hidden,
    'memberships', v_memberships,
    'classes', v_classes,
    'active_class_count', v_active_class_count,
    'active_leader_team', v_active_leader
  );
  v_fingerprint := md5(v_payload::text);

  return jsonb_build_object(
    'found', true,
    'eligible', v_eligible,
    'reason', v_reason,
    'email', v_auth->>'email',
    'auth_uid', v_uid,
    'display_name', v_auth->>'display_name',
    'auth_status', v_auth->>'auth_status',
    'has_profile', v_profile.id is not null,
    'profile', v_profile_json,
    'current_type', v_current_type,
    'memberships', v_memberships,
    'classes', v_classes,
    'active_class_count', v_active_class_count,
    'active_leader_team', v_active_leader,
    'target_team', case when p_target_team_id is null then null else jsonb_build_object(
      'id', p_target_team_id, 'name', p_target_team_name, 'team_code', p_target_team_code,
      'hidden', v_target_hidden,
      'leader_profile_id', (select t.leader_profile_id from public.campus_teams t where t.id = p_target_team_id)
    ) end,
    'effect', jsonb_build_object('mode', v_effect_mode, 'effective_on', v_effective),
    'changes', v_changes,
    'confirm', v_payload,
    'fingerprint', v_fingerprint
  );
end $$;

create or replace function public.campus_admin_lookup_account(
  p_email text,
  p_team_id uuid default null,
  p_team_name text default null
) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_team public.campus_teams%rowtype;
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  if p_team_id is not null then
    select * into v_team from public.campus_teams t where t.id = p_team_id;
    if v_team.id is null then
      return jsonb_build_object(
        'found', false, 'eligible', false, 'reason', 'team_not_found',
        'email', lower(btrim(coalesce(p_email, '')))
      );
    end if;
  end if;
  -- 建队模式必须把拟用团队名一起纳入确认指纹，防止确认后改名；已建团队用库内名称。
  return public.campus_admin_preview(
    p_email,
    p_team_id,
    case when p_team_id is null then nullif(btrim(coalesce(p_team_name, '')), '') else v_team.name end,
    case when p_team_id is null then null else v_team.team_code end,
    case when p_team_id is null then false else v_team.hidden end,
    case when p_team_id is null then 'create' else 'grant' end
  );
end $$;

-- ---------- 4. 管理员团队列表（只读，含负责人状态） ----------
create or replace function public.campus_admin_teams()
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
      'created_at', t.created_at,
      'leader_profile_id', t.leader_profile_id,
      'leaders', coalesce((
        select jsonb_agg(jsonb_build_object(
          'profile_id', m.profile_id,
          'display_name', p.display_name,
          'pending', (m.joined_at at time zone 'Asia/Shanghai')::date > v_today
        ) order by p.display_name, m.profile_id)
        from public.campus_team_members m
        join public.campus_profiles p on p.id = m.profile_id
        where m.team_id = t.id and m.role = 'team_leader' and m.active
      ), '[]'::jsonb),
      'leader_count', (
        select count(*)::int from public.campus_team_members m
         where m.team_id = t.id and m.role = 'team_leader' and m.active
      ),
      'pending_leader_count', (
        select count(*)::int from public.campus_team_members m
         where m.team_id = t.id and m.role = 'team_leader' and m.active
           and (m.joined_at at time zone 'Asia/Shanghai')::date > v_today
      )
    ) order by t.name, t.id), '[]'::jsonb)
    from public.campus_teams t
  );
end $$;

-- ---------- 5. 成员周期助手：仅同角色复用旧周期 ----------
-- SQL-12 的版本会在“同团队学生/老师升级负责人”时复用 effective_to = p_from 的旧周期，
-- 并把旧周期的 role 改成 team_leader，等于改写历史、当天提前提权。这里只允许：
--   * 同角色退出重入：沿用 SQL-12 的复用行为；
--   * 新角色但周期本身从 p_from 开始（没有历史区间）：可以改 role；
--   * 其他不同角色：把旧周期保留到 p_from，另插一条从 p_from 开始的新角色周期。
create or replace function public.campus_open_team_period(
  p_team_id uuid,
  p_profile_id uuid,
  p_role public.campus_member_role,
  p_from date,
  p_source text
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_id uuid;
  v_role public.campus_member_role;
  v_from date;
begin
  select p.id, p.role, p.effective_from
    into v_id, v_role, v_from
    from public.campus_membership_periods p
   where p.kind = 'team' and p.team_id = p_team_id and p.profile_id = p_profile_id
     and (p.effective_to is null or p.effective_to = p_from)
   order by p.effective_from desc
   limit 1
   for update;

  if v_id is not null and (v_role is not distinct from p_role or v_from >= p_from) then
    update public.campus_membership_periods
       set role = p_role, effective_to = null, source = p_source, updated_at = now()
     where id = v_id;
  else
    insert into public.campus_membership_periods(
      kind, team_id, profile_id, role, effective_from, source
    ) values ('team', p_team_id, p_profile_id, p_role, p_from, p_source);
  end if;
end $$;

-- ---------- 6. 授权内部实现（只允许管理员入口调用） ----------
-- 锁顺序固定：团队 -> auth.users -> profile。拿锁后重新读取完整邮箱与状态，
-- 再重算确认预览并比对指纹；任何不一致都抛错，由调用事务整笔回滚。
create or replace function public.campus_admin_apply_leader(
  p_team_id uuid,
  p_email text,
  p_expected_auth_uid text,
  p_expected_profile_id uuid,
  p_mode text,
  p_expected_fingerprint text default null,
  p_create_team_name text default null
) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_today date := public.campus_shanghai_today();
  v_team public.campus_teams%rowtype;
  v_profile public.campus_profiles%rowtype;
  v_member public.campus_team_members%rowtype;
  v_preview jsonb;
  v_current_type public.campus_account_type;
  v_pending boolean;
  v_effective date;
  v_effective_ts timestamptz;
  v_joined timestamptz;
  v_created_profile boolean := false;
  v_closed_teams integer := 0;
  v_closed_classes integer := 0;
  v_pointer_reset boolean := false;
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_expected_uid text := lower(btrim(coalesce(p_expected_auth_uid, '')));
  v_locked_uid text;
  v_locked_email text;
  v_locked_banned timestamptz;
  v_locked_confirmed timestamptz;
  v_target_id uuid;
  v_target_name text;
  v_target_code text;
  v_target_hidden boolean;
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  if p_mode not in ('create', 'grant') then raise exception 'invalid_grant_mode'; end if;
  if v_expected_uid = '' then raise exception 'lookup_required'; end if;
  if coalesce(btrim(p_expected_fingerprint), '') = '' then raise exception 'lookup_required'; end if;

  -- 1) 团队锁
  select * into v_team from public.campus_teams t where t.id = p_team_id for update;
  if v_team.id is null then raise exception 'team_not_found'; end if;
  if v_team.hidden then raise exception 'team_hidden'; end if;

  -- 2) auth.users 锁：按核对时的稳定 UID 锁，再重读完整邮箱与状态。
  select u.id::text, lower(u.email), u.banned_until, u.email_confirmed_at
    into v_locked_uid, v_locked_email, v_locked_banned, v_locked_confirmed
    from auth.users u
   where u.id::text = v_expected_uid
   for update;
  if v_locked_uid is null then raise exception 'account_not_found'; end if;
  if v_locked_email is distinct from v_email then raise exception 'lookup_stale'; end if;
  if v_locked_banned is not null and v_locked_banned > now() then raise exception 'auth_disabled'; end if;
  if v_locked_confirmed is null then raise exception 'email_unconfirmed'; end if;

  -- 3) profile 锁（与其它入口统一为 auth -> profile）
  select * into v_profile from public.campus_profiles p
   where p.auth_uid = v_locked_uid for update;

  -- 4) 目标团队用于指纹的字段：建队模式不暴露新建团队的随机代号。
  if p_mode = 'create' then
    v_target_id := null;
    v_target_name := coalesce(nullif(btrim(p_create_team_name), ''), v_team.name);
    v_target_code := null;
    v_target_hidden := false;
  else
    v_target_id := v_team.id;
    v_target_name := v_team.name;
    v_target_code := v_team.team_code;
    v_target_hidden := v_team.hidden;
  end if;

  -- 5) 锁后重算，绝不采信客户端自报的资格判断。
  v_preview := public.campus_admin_preview(
    v_email, v_target_id, v_target_name, v_target_code, v_target_hidden, p_mode
  );
  if (v_preview->>'found')::boolean is not true then
    raise exception '%', coalesce(v_preview->>'reason', 'account_not_found');
  end if;
  if (v_preview->>'auth_uid') is distinct from v_locked_uid then raise exception 'lookup_stale'; end if;
  if (v_preview->'confirm'->>'profile_id') is distinct from p_expected_profile_id::text then
    raise exception 'lookup_stale';
  end if;
  if (v_preview->>'fingerprint') is distinct from p_expected_fingerprint then
    raise exception 'confirm_stale';
  end if;
  if (v_preview->>'eligible')::boolean is not true then
    raise exception '%', coalesce(v_preview->>'reason', 'not_eligible');
  end if;

  if v_profile.id is not null then
    v_current_type := public.campus_account_type_on(v_profile.id, v_today);
  end if;

  v_pending := (v_preview->'effect'->>'mode') = 'next_day';
  v_effective := (v_preview->'effect'->>'effective_on')::date;
  v_effective_ts := (v_effective::timestamp at time zone 'Asia/Shanghai');
  v_joined := case when v_pending then v_effective_ts else now() end;

  -- 新账号：建立负责人资料；已有学生/老师资料不在今天改 account_type。
  if v_profile.id is null then
    insert into public.campus_profiles(auth_uid, display_name, account_type)
    values (
      v_locked_uid,
      left(coalesce(nullif(v_preview->>'display_name', ''), '负责人'), 80),
      'team_leader'
    )
    returning * into v_profile;
    v_created_profile := true;
  else
    -- 旧团队、班级关系次日关闭；今天仍由 SQL-12 的当日周期提供原权限。
    update public.campus_team_members m
       set active = false, left_at = v_effective_ts
     where m.profile_id = v_profile.id and m.active and m.team_id <> p_team_id;
    get diagnostics v_closed_teams = row_count;

    update public.campus_class_members cm
       set active = false, left_at = v_effective_ts
     where cm.profile_id = v_profile.id and cm.active;
    get diagnostics v_closed_classes = row_count;

    -- 隐藏团队的旧负责人周期不再占用“一个在用团队”的唯一名额。
    update public.campus_team_members m
       set active = false, left_at = coalesce(m.left_at, now())
      from public.campus_teams t
     where m.team_id = t.id and m.profile_id = v_profile.id
       and m.role = 'team_leader' and m.active and t.hidden;
    update public.campus_membership_periods p
       set effective_to = v_today, updated_at = now()
      from public.campus_teams t
     where p.kind = 'team' and p.team_id = t.id and p.profile_id = v_profile.id
       and p.role = 'team_leader' and p.effective_to is null
       and t.hidden and p.effective_from < v_today;
    delete from public.campus_membership_periods p
     using public.campus_teams t
     where p.kind = 'team' and p.team_id = t.id and p.profile_id = v_profile.id
       and p.role = 'team_leader' and p.effective_to is null
       and t.hidden and p.effective_from >= v_today;
  end if;

  -- 身份版本：今天不改 profile.account_type，次日由版本接管。
  update public.campus_profile_identity_periods x
     set effective_to = v_effective, updated_at = now()
   where x.profile_id = v_profile.id and x.effective_to is null and x.effective_from < v_effective;
  delete from public.campus_profile_identity_periods x
   where x.profile_id = v_profile.id and x.effective_to is null and x.effective_from >= v_effective;
  insert into public.campus_profile_identity_periods(
    profile_id, account_type, effective_from, source
  ) values (v_profile.id, 'team_leader', v_effective, 'admin_grant')
  on conflict (profile_id, effective_from) do update
    set account_type = 'team_leader', effective_to = null, updated_at = now();

  -- 同一团队成员行唯一；学生/老师转负责人时升级该行，触发器按次日切换周期。
  -- 同团队不同角色由上面的 campus_open_team_period 保留旧周期并另开次日周期。
  select * into v_member from public.campus_team_members m
   where m.team_id = p_team_id and m.profile_id = v_profile.id for update;
  if v_member.id is null then
    insert into public.campus_team_members(team_id, profile_id, role, active, joined_at, left_at)
    values (p_team_id, v_profile.id, 'team_leader', true, v_joined, null);
  else
    update public.campus_team_members
       set role = 'team_leader', active = true, joined_at = v_joined, left_at = null
     where id = v_member.id;
  end if;

  -- 主负责人指针只在空指针或指针失效时更新；多名负责人时保留原主指针。
  if v_team.leader_profile_id is null or not exists (
    select 1 from public.campus_team_members m
     where m.team_id = p_team_id and m.profile_id = v_team.leader_profile_id
       and m.role = 'team_leader' and m.active
  ) then
    update public.campus_teams
       set leader_profile_id = v_profile.id, updated_at = now()
     where id = p_team_id;
    v_pointer_reset := true;
  end if;

  return jsonb_build_object(
    'status', 'granted',
    'team_id', p_team_id,
    'team_name', v_team.name,
    'team_code', v_team.team_code,
    'profile_id', v_profile.id,
    'display_name', v_profile.display_name,
    'email', v_locked_email,
    'auth_uid', v_locked_uid,
    'created_profile', v_created_profile,
    'mode', case when v_pending then 'next_day' else 'immediate' end,
    'effective_on', v_effective,
    'closed_team_relations', v_closed_teams,
    'closed_class_relations', v_closed_classes,
    'primary_pointer_updated', v_pointer_reset,
    'confirm_fingerprint', v_preview->>'fingerprint'
  );
end $$;

-- ---------- 7. 管理员新建团队与授权入口 ----------
create or replace function public.campus_admin_create_team(
  p_name text,
  p_leader_email text default null,
  p_expected_auth_uid text default null,
  p_expected_profile_id uuid default null,
  p_confirm_fingerprint text default null
) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_name text := btrim(coalesce(p_name, ''));
  v_email text := lower(btrim(coalesce(p_leader_email, '')));
  v_team_id uuid;
  v_code text;
  v_leader jsonb;
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  if char_length(v_name) < 1 or char_length(v_name) > 80 then raise exception 'team_name_invalid'; end if;
  if v_email <> '' then
    if coalesce(btrim(coalesce(p_expected_auth_uid, '')), '') = '' then raise exception 'lookup_required'; end if;
    if coalesce(btrim(coalesce(p_confirm_fingerprint, '')), '') = '' then raise exception 'lookup_required'; end if;
  end if;

  v_code := public.campus_new_code('team');
  insert into public.campus_teams(name, team_code, leader_profile_id)
  values (v_name, v_code, null)
  returning id into v_team_id;

  if v_email <> '' then
    -- 同一事务内授权；邮箱换 UID、资料变化或指纹不符时整个建团队动作回滚，不留半条数据。
    v_leader := public.campus_admin_apply_leader(
      v_team_id, v_email, p_expected_auth_uid, p_expected_profile_id, 'create',
      p_confirm_fingerprint, v_name
    );
  end if;

  return jsonb_build_object(
    'team_id', v_team_id,
    'team_code', v_code,
    'name', v_name,
    'leader', v_leader,
    'status', case when v_leader is null then 'team_created_pending_leader' else 'team_created_with_leader' end
  );
end $$;

create or replace function public.campus_admin_authorize_leader(
  p_team_id uuid,
  p_email text,
  p_expected_auth_uid text,
  p_expected_profile_id uuid default null,
  p_confirm_fingerprint text default null
) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
begin
  if not public.campus_is_system_admin() then raise exception 'not_system_admin'; end if;
  if coalesce(btrim(coalesce(p_expected_auth_uid, '')), '') = '' then raise exception 'lookup_required'; end if;
  if coalesce(btrim(coalesce(p_confirm_fingerprint, '')), '') = '' then raise exception 'lookup_required'; end if;
  -- 与内部实现保持团队 -> auth -> profile 的锁顺序。
  perform 1 from public.campus_teams t where t.id = p_team_id for update;
  if not found then raise exception 'team_not_found'; end if;
  return public.campus_admin_apply_leader(
    p_team_id, p_email, p_expected_auth_uid, p_expected_profile_id, 'grant', p_confirm_fingerprint, null
  );
end $$;

-- ---------- 8. 兼容旧流程：负责人自己建团队仍可当天管理 ----------
create or replace function public.campus_create_team(p_name text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_profile uuid := public.campus_my_profile_id();
  v_team_id uuid;
  v_code text;
  v_name text := btrim(coalesce(p_name, ''));
  v_type public.campus_account_type;
begin
  if v_profile is null then raise exception 'not_registered'; end if;
  v_type := public.campus_account_type_on(v_profile, public.campus_shanghai_today());
  if v_type is distinct from 'team_leader' then raise exception 'team_leader_only'; end if;
  if char_length(v_name) < 1 or char_length(v_name) > 80 then raise exception 'team_name_invalid'; end if;
  perform 1 from public.campus_profiles where id = v_profile for update;
  if exists (
    select 1 from public.campus_team_members m
     where m.profile_id = v_profile and m.role = 'team_leader' and m.active
  ) then raise exception 'active_team_limit_reached'; end if;
  -- 隐藏团队的旧负责人周期不再占用唯一开放周期；保留今天以前的记录。
  update public.campus_membership_periods p
     set effective_to = public.campus_shanghai_today(), updated_at = now()
    from public.campus_teams t
   where p.kind = 'team' and p.team_id = t.id and p.profile_id = v_profile
     and p.role = 'team_leader' and p.effective_to is null
     and t.hidden and p.effective_from < public.campus_shanghai_today();
  delete from public.campus_membership_periods p
   using public.campus_teams t
   where p.kind = 'team' and p.team_id = t.id and p.profile_id = v_profile
     and p.role = 'team_leader' and p.effective_to is null
     and t.hidden and p.effective_from >= public.campus_shanghai_today();
  v_code := public.campus_new_code('team');
  insert into public.campus_teams(name, team_code, leader_profile_id)
  values (v_name, v_code, v_profile) returning id into v_team_id;
  insert into public.campus_team_members(team_id, profile_id, role)
  values (v_team_id, v_profile, 'team_leader');
  return jsonb_build_object('team_id', v_team_id, 'team_code', v_code, 'name', v_name);
end $$;

-- ---------- 9. 权限来源只看当天/待生效周期与已生效成员行 ----------
-- 不再用 campus_teams.leader_profile_id 直接授予权限，避免待生效负责人提前进入。
create or replace function public.campus_has_team_role(p_team_id uuid, p_roles campus_member_role[])
returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select exists (
    select 1
      from public.campus_teams t
     where t.id = p_team_id
       and not t.hidden
       and (
         exists (
           select 1 from public.campus_team_members m
            where m.team_id = t.id
              and m.profile_id = public.campus_my_profile_id()
              and m.role = 'team_leader' and m.active
              and (m.joined_at at time zone 'Asia/Shanghai')::date
                  <= public.campus_shanghai_today()
              and 'team_leader' = any(p_roles)
         )
         or public.campus_team_role_on(
              p_team_id, public.campus_my_profile_id(), public.campus_shanghai_today()
            ) = any(p_roles)
       )
  )
$$;

-- ---------- 10. 旧入口统一改用身份周期，避免转负责人后仍按旧身份加入/登记 ----------
create or replace function public.campus_lookup_team_code(p_code text)
returns table(team_id uuid, team_name text, team_code text)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_profile uuid := public.campus_my_profile_id();
begin
  if v_profile is null then raise exception 'not_registered'; end if;
  if public.campus_account_type_on(v_profile, public.campus_shanghai_today()) is distinct from 'student' then
    raise exception 'student_only';
  end if;
  if exists (
    select 1 from public.campus_team_members m
     where m.profile_id = v_profile and m.role = 'team_leader' and m.active
  ) then raise exception 'leader_account_transition'; end if;
  return query
    select t.id, t.name, t.team_code
      from public.campus_teams t
     where t.team_code = upper(btrim(coalesce(p_code, '')))
       and not t.hidden;
end $$;

create or replace function public.campus_join_team(p_code text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_profile uuid := public.campus_my_profile_id();
  v_uid text := public.campus_jwt_uid();
  v_team public.campus_teams%rowtype;
begin
  if v_profile is null then raise exception 'not_registered'; end if;
  -- 先锁 auth，再锁 profile；待转负责人检查必须放在锁后，避免等待期间关系变化。
  if v_uid is not null then
    perform 1 from auth.users u where u.id::text = v_uid for update;
  end if;
  perform 1 from public.campus_profiles p where p.id = v_profile for update;
  if not exists (
    select 1 from public.campus_profiles p where p.id = v_profile and p.active
  ) then raise exception 'student_only'; end if;
  if public.campus_account_type_on(v_profile, public.campus_shanghai_today()) is distinct from 'student' then
    raise exception 'student_only';
  end if;
  if exists (
    select 1 from public.campus_team_members m
     where m.profile_id = v_profile and m.role = 'team_leader' and m.active
  ) then raise exception 'leader_account_transition'; end if;

  select * into v_team from public.campus_teams
   where team_code = upper(btrim(coalesce(p_code, ''))) and not hidden;
  if v_team.id is null then raise exception 'team_code_invalid'; end if;
  if exists (
    select 1 from public.campus_team_members m
     where m.profile_id = v_profile and m.role = 'student' and m.active
  ) then raise exception 'already_in_team'; end if;
  insert into public.campus_team_members(team_id, profile_id, role)
  values (v_team.id, v_profile, 'student');
  return jsonb_build_object('team_id', v_team.id, 'team_name', v_team.name, 'team_code', v_team.team_code);
end $$;

create or replace function public.campus_lookup_class_code(p_code text)
returns table(class_id uuid, class_name text, class_code text, team_id uuid)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_profile uuid := public.campus_my_profile_id();
begin
  if v_profile is null then raise exception 'student_only'; end if;
  if public.campus_account_type_on(v_profile, public.campus_shanghai_today()) is distinct from 'student' then
    raise exception 'student_only';
  end if;
  if exists (
    select 1 from public.campus_team_members m
     where m.profile_id = v_profile and m.role = 'team_leader' and m.active
  ) then raise exception 'leader_account_transition'; end if;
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
declare
  v_profile uuid := public.campus_my_profile_id();
  v_uid text := public.campus_jwt_uid();
  v_class public.campus_classes%rowtype;
begin
  if v_profile is null then raise exception 'student_only'; end if;
  if v_uid is not null then
    perform 1 from auth.users u where u.id::text = v_uid for update;
  end if;
  perform 1 from public.campus_profiles p where p.id = v_profile for update;
  if not exists (
    select 1 from public.campus_profiles p where p.id = v_profile and p.active
  ) then raise exception 'student_only'; end if;
  if public.campus_account_type_on(v_profile, public.campus_shanghai_today()) is distinct from 'student' then
    raise exception 'student_only';
  end if;
  if exists (
    select 1 from public.campus_team_members m
     where m.profile_id = v_profile and m.role = 'team_leader' and m.active
  ) then raise exception 'leader_account_transition'; end if;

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

-- 注册/登记：邀请码行锁 -> auth.users 锁 -> profile 锁；身份按上海当天周期判断，
-- 待转负责人（成员行已标记 team_leader）在锁后重查并拒绝，覆盖纯 Auth 并发登记。
create or replace function public.campus_register_with_invite(p_code text, p_full_name text) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_uid text := public.campus_jwt_uid();
  v_inv public.campus_invite_codes%rowtype;
  v_profile public.campus_profiles%rowtype;
  v_current_type public.campus_account_type;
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

  -- 与管理员授权统一：auth 先于 profile，纯 Auth 并发登记只会串行进入一次。
  perform 1 from auth.users u where u.id::text = v_uid for update;
  select * into v_profile from public.campus_profiles where auth_uid = v_uid for update;

  if v_profile.id is not null then
    if exists (
      select 1 from public.campus_team_members m
       where m.profile_id = v_profile.id and m.role = 'team_leader' and m.active
    ) then raise exception 'leader_account_transition'; end if;
    v_current_type := public.campus_account_type_on(v_profile.id, public.campus_shanghai_today());
  end if;

  if v_profile.id is null then
    insert into public.campus_profiles(auth_uid, display_name, account_type)
    values (v_uid, v_name, v_inv.invite_type::text::campus_account_type)
    returning * into v_profile;
    v_new := true;
  elsif v_current_type::text <> v_inv.invite_type::text then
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
  return jsonb_build_object('profile_id', v_profile.id, 'account_type', public.campus_account_type_on(v_profile.id, public.campus_shanghai_today()),
                            'team_id', case when v_inv.invite_type = 'teacher' then v_inv.team_id else null end,
                            'created_profile', v_new, 'used_count', v_inv.used_count + 1);
end $$;

-- ---------- 11. 我的上下文：身份按日期，团队不靠主指针提前显示 ----------
create or replace function public.campus_my_context(
  p_date date default null
) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $body$
declare
  v_profile uuid := public.campus_my_profile_id();
  v_admin boolean := public.campus_is_system_admin();
  v_today date := public.campus_shanghai_today();
  v_date date := coalesce(p_date, v_today);
  v_profile_json jsonb;
  v_memberships jsonb := '[]'::jsonb;
  v_teams jsonb := '[]'::jsonb;
begin
  if v_date > v_today then raise exception 'date_out_of_scope'; end if;
  if not v_admin and v_date < v_today - 1 then raise exception 'date_out_of_scope'; end if;
  if v_profile is not null then
    select jsonb_build_object(
             'id', p.id, 'display_name', p.display_name,
             'account_type', public.campus_account_type_on(p.id, v_date),
             'base_account_type', p.account_type,
             'active', p.active
           )
      into v_profile_json
      from public.campus_profiles p where p.id = v_profile;

    select coalesce(jsonb_agg(jsonb_build_object('team_id', r.team_id, 'role', r.role)
                              order by r.team_id), '[]'::jsonb)
      into v_memberships
      from public.campus_my_team_roles_on(v_profile, v_date) r;
  end if;

  if v_admin then
    select coalesce(jsonb_agg(to_jsonb(t) order by t.name, t.id), '[]'::jsonb)
      into v_teams
      from public.campus_teams t;
  elsif v_profile is not null then
    select coalesce(jsonb_agg(to_jsonb(t) order by t.name, t.id), '[]'::jsonb)
      into v_teams
      from public.campus_teams t
     where not t.hidden
       and (
         exists (
           select 1 from public.campus_team_members m
            where m.team_id = t.id and m.profile_id = v_profile
              and m.role = 'team_leader' and m.active
              and (m.joined_at at time zone 'Asia/Shanghai')::date <= v_today
         )
         or exists (
           select 1 from jsonb_array_elements(v_memberships) e
            where (e.value->>'team_id')::uuid = t.id
         )
       );
    v_memberships := v_memberships || coalesce((
      select jsonb_agg(jsonb_build_object('team_id', t.id, 'role', 'team_leader') order by t.id)
        from public.campus_teams t
       where not t.hidden
         and exists (
           select 1 from public.campus_team_members m
            where m.team_id = t.id and m.profile_id = v_profile
              and m.role = 'team_leader' and m.active
              and (m.joined_at at time zone 'Asia/Shanghai')::date <= v_today
         )
         and not exists (
           select 1 from jsonb_array_elements(v_memberships) e
            where (e.value->>'team_id')::uuid = t.id
         )
    ), '[]'::jsonb);
  end if;

  return jsonb_build_object(
    'profile', v_profile_json,
    'system_admin', v_admin,
    'memberships', v_memberships,
    'teams', v_teams
  );
end $body$;

-- ---------- 12. 权限：新增表全锁；新函数只给 authenticated，函数内再验管理员 ----------
alter table public.campus_profile_identity_periods enable row level security;
revoke all on public.campus_profile_identity_periods from public, anon, authenticated;

revoke all on function public.campus_account_type_on(uuid, date) from public, anon, authenticated;
revoke all on function public.campus_admin_find_auth(text) from public, anon, authenticated;
revoke all on function public.campus_admin_preview(text, uuid, text, text, boolean, text) from public, anon, authenticated;
revoke all on function public.campus_admin_apply_leader(uuid, text, text, uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.campus_open_team_period(uuid, uuid, public.campus_member_role, date, text) from public, anon, authenticated;
revoke all on function public.campus_lookup_team_code(text) from public, anon;
revoke all on function public.campus_join_team(text) from public, anon;
revoke all on function public.campus_lookup_class_code(text) from public, anon;
revoke all on function public.campus_join_class(text) from public, anon;
revoke all on function public.campus_register_with_invite(text, text) from public, anon;

revoke all on function public.campus_admin_lookup_account(text, uuid, text) from public, anon;
revoke all on function public.campus_admin_teams() from public, anon;
revoke all on function public.campus_admin_create_team(text, text, text, uuid, text) from public, anon;
revoke all on function public.campus_admin_authorize_leader(uuid, text, text, uuid, text) from public, anon;

grant execute on function public.campus_lookup_team_code(text) to authenticated;
grant execute on function public.campus_join_team(text) to authenticated;
grant execute on function public.campus_lookup_class_code(text) to authenticated;
grant execute on function public.campus_join_class(text) to authenticated;
grant execute on function public.campus_register_with_invite(text, text) to authenticated;

grant execute on function public.campus_admin_lookup_account(text, uuid, text) to authenticated;
grant execute on function public.campus_admin_teams() to authenticated;
grant execute on function public.campus_admin_create_team(text, text, text, uuid, text) to authenticated;
grant execute on function public.campus_admin_authorize_leader(uuid, text, text, uuid, text) to authenticated;

commit;
