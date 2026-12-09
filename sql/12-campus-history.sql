-- 校园版增量 12：历史统计正式实现（任务版本、成员有效期、基线、统一报表）
-- 前置：08-campus-schema.sql、09-campus-security.sql。
-- 幂等：可重复执行；不重置已存在基线，不删除历史版本或成员周期。
-- 边界：不建存储桶、不上传照片、不执行照片清理，不涉及 11 号脚本；不修改旧版 01–07。
--
-- 业务口径（本次实现，可由用户撤回）：
--   1. 已开始任务的标题、截止、星期、范围、接收者修改，上海时间次日 00:00 生效；
--      同一天多次编辑只保留一份次日版本。未开始任务直接更新其待生效版本。
--   2. 成员统计与任务分配按当天上海 00:00 的关系；当天加入、换班、退出次日生效。
--   3. 精确统计基线为脚本首次执行后的第一个完整上海自然日；基线前只保留打卡事实。
--   4. 隐藏团队历史仅系统管理员可查；普通老师/负责人只能看授权中的在用团队。

begin;

-- ---------- 1. 基线、任务版本、成员周期 ----------
create table if not exists public.campus_history_settings (
  id              boolean primary key default true check (id),
  baseline_date   date not null,
  initialized_at  timestamptz not null default now()
);

create table if not exists public.campus_task_plan_versions (
  id            uuid primary key default gen_random_uuid(),
  team_id       uuid not null references public.campus_teams(id) on delete restrict,
  task_plan_id  uuid not null references public.campus_task_plans(id) on delete restrict,
  effective_on  date not null,
  title         text not null,
  scope         public.campus_task_scope not null,
  class_id      uuid references public.campus_classes(id) on delete restrict,
  starts_on     date not null,
  items         jsonb not null default '[]'::jsonb,
  recipients    uuid[] not null default array[]::uuid[],
  source        text not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  created_by    uuid references public.campus_profiles(id) on delete restrict,
  unique (task_plan_id, effective_on),
  check (jsonb_typeof(items) = 'array'),
  check (
    (scope = 'team' and class_id is null)
    or (scope in ('class', 'selected_students') and class_id is not null)
  )
);
create index if not exists campus_task_plan_versions_team_idx
  on public.campus_task_plan_versions (team_id, effective_on);
create index if not exists campus_task_plan_versions_plan_idx
  on public.campus_task_plan_versions (task_plan_id, effective_on desc);

create table if not exists public.campus_membership_periods (
  id              uuid primary key default gen_random_uuid(),
  kind            text not null check (kind in ('team', 'class')),
  team_id         uuid references public.campus_teams(id) on delete restrict,
  class_id        uuid references public.campus_classes(id) on delete restrict,
  profile_id      uuid not null references public.campus_profiles(id) on delete restrict,
  role            public.campus_member_role,
  effective_from  date not null,
  effective_to    date,
  source          text not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  check (effective_to is null or effective_to > effective_from),
  check (
    (kind = 'team' and team_id is not null and class_id is null and role is not null)
    or (kind = 'class' and class_id is not null and team_id is null and role is null)
  )
);
create index if not exists campus_membership_periods_team_idx
  on public.campus_membership_periods (team_id, profile_id, effective_from);
create index if not exists campus_membership_periods_class_idx
  on public.campus_membership_periods (class_id, profile_id, effective_from);
create unique index if not exists campus_one_open_student_team_period_idx
  on public.campus_membership_periods (profile_id)
  where kind = 'team' and role = 'student' and effective_to is null;
create unique index if not exists campus_one_open_leader_team_period_idx
  on public.campus_membership_periods (profile_id)
  where kind = 'team' and role = 'team_leader' and effective_to is null;
create unique index if not exists campus_one_open_class_period_idx
  on public.campus_membership_periods (profile_id)
  where kind = 'class' and effective_to is null;

-- ---------- 2. 基础日期助手 ----------
create or replace function public.campus_shanghai_today() returns date
language sql stable
as $$ select (now() at time zone 'Asia/Shanghai')::date $$;

create or replace function public.campus_history_baseline() returns date
language sql stable security definer set search_path = public, pg_temp
as $$
  select s.baseline_date from public.campus_history_settings s where s.id
$$;

create or replace function public.campus_period_effective_date() returns date
language sql stable security definer set search_path = public, pg_temp
as $$
  select greatest(
    coalesce((select s.baseline_date from public.campus_history_settings s where s.id),
             public.campus_shanghai_today() + 1),
    public.campus_shanghai_today() + 1
  )
$$;

-- ---------- 3. 按日期的成员关系 ----------
-- 规则：先读日期周期；只有“今天/昨天”的旧数据在没有任何周期时才回退现表，
-- 且只接受在目标日之前已加入的成员，避免新加入者当天提前出现。
-- 基線前的班级归属不提供精确回填；报表使用 campus_class_id_historical。

create or replace function public.campus_team_role_on(
  p_team_id uuid,
  p_profile_id uuid,
  p_date date
) returns public.campus_member_role
language plpgsql stable security definer set search_path = public, pg_temp
as $body$
declare
  v_base date := public.campus_history_baseline();
  v_today date := public.campus_shanghai_today();
  v_role public.campus_member_role;
begin
  if p_date is null or p_profile_id is null or p_team_id is null then return null; end if;
  select p.role into v_role
    from public.campus_membership_periods p
   where p.kind = 'team' and p.team_id = p_team_id and p.profile_id = p_profile_id
     and p.effective_from <= p_date
     and (p.effective_to is null or p.effective_to > p_date)
   order by p.effective_from desc
   limit 1;
  if v_role is not null then return v_role; end if;
  if (v_base is null or p_date < v_base) and p_date >= v_today - 1 and p_date <= v_today then
    select m.role into v_role
      from public.campus_team_members m
     where m.team_id = p_team_id and m.profile_id = p_profile_id and m.active
       and (m.joined_at at time zone 'Asia/Shanghai')::date < p_date
     limit 1;
  end if;
  return v_role;
end $body$;

create or replace function public.campus_class_id_on(
  p_team_id uuid,
  p_profile_id uuid,
  p_date date
) returns uuid
language plpgsql stable security definer set search_path = public, pg_temp
as $body$
declare
  v_base date := public.campus_history_baseline();
  v_today date := public.campus_shanghai_today();
  v_class uuid;
begin
  if p_date is null or p_profile_id is null or p_team_id is null then return null; end if;
  select p.class_id into v_class
    from public.campus_membership_periods p
    join public.campus_classes c on c.id = p.class_id
   where p.kind = 'class' and p.profile_id = p_profile_id and c.team_id = p_team_id
     and p.effective_from <= p_date
     and (p.effective_to is null or p.effective_to > p_date)
   order by p.effective_from desc
   limit 1;
  if v_class is not null then return v_class; end if;
  if (v_base is null or p_date < v_base) and p_date >= v_today - 1 and p_date <= v_today then
    select cm.class_id into v_class
      from public.campus_class_members cm
      join public.campus_classes c on c.id = cm.class_id
     where cm.profile_id = p_profile_id and cm.active and c.team_id = p_team_id
       and (cm.joined_at at time zone 'Asia/Shanghai')::date < p_date
     limit 1;
  end if;
  return v_class;
end $body$;

-- 报表专用：基线前班级归属没有证据，返回 null，不用今天的班级倒推。
create or replace function public.campus_class_id_historical(
  p_team_id uuid,
  p_profile_id uuid,
  p_date date
) returns uuid
language sql stable security definer set search_path = public, pg_temp
as $body$
  select case
    when public.campus_history_baseline() is null
      or p_date < public.campus_history_baseline() then null
    else public.campus_class_id_on(p_team_id, p_profile_id, p_date)
  end
$body$;

create or replace function public.campus_team_members_on(
  p_team_id uuid,
  p_date date
) returns table(profile_id uuid, display_name text, role public.campus_member_role)
language plpgsql stable security definer set search_path = public, pg_temp
as $body$
declare
  v_base date := public.campus_history_baseline();
  v_today date := public.campus_shanghai_today();
  v_has_period boolean;
begin
  if p_date is null then return; end if;
  select exists (
    select 1 from public.campus_membership_periods p
     where p.kind = 'team' and p.team_id = p_team_id
       and p.effective_from <= p_date
       and (p.effective_to is null or p.effective_to > p_date)
  ) into v_has_period;
  if v_has_period then
    return query
      select x.profile_id, x.display_name, x.role
        from (
          select distinct on (p.profile_id) p.profile_id, pr.display_name, p.role, p.effective_from
            from public.campus_membership_periods p
            join public.campus_profiles pr on pr.id = p.profile_id
           where p.kind = 'team' and p.team_id = p_team_id
             and p.effective_from <= p_date
             and (p.effective_to is null or p.effective_to > p_date)
           order by p.profile_id, p.effective_from desc
        ) x
       order by x.display_name, x.profile_id;
    return;
  end if;
  if (v_base is null or p_date < v_base) and p_date >= v_today - 1 and p_date <= v_today then
    return query
      select m.profile_id, pr.display_name, m.role
        from public.campus_team_members m
        join public.campus_profiles pr on pr.id = m.profile_id
       where m.team_id = p_team_id and m.active
         and (m.joined_at at time zone 'Asia/Shanghai')::date < p_date
       order by pr.display_name, m.profile_id;
  end if;
end $body$;

create or replace function public.campus_team_students_on(
  p_team_id uuid,
  p_date date
) returns table(profile_id uuid, display_name text)
language plpgsql stable security definer set search_path = public, pg_temp
as $body$
begin
  return query
    select m.profile_id, m.display_name
      from public.campus_team_members_on(p_team_id, p_date) m
     where m.role = 'student'
     order by m.display_name, m.profile_id;
end $body$;

create or replace function public.campus_class_students_on(
  p_class_id uuid,
  p_date date
) returns table(profile_id uuid, display_name text)
language plpgsql stable security definer set search_path = public, pg_temp
as $body$
declare
  v_base date := public.campus_history_baseline();
  v_today date := public.campus_shanghai_today();
  v_has_period boolean;
begin
  if p_date is null or p_class_id is null then return; end if;
  select exists (
    select 1 from public.campus_membership_periods p
     where p.kind = 'class' and p.class_id = p_class_id
       and p.effective_from <= p_date
       and (p.effective_to is null or p.effective_to > p_date)
  ) into v_has_period;
  if v_has_period then
    return query
      select x.profile_id, x.display_name
        from (
          select distinct on (p.profile_id) p.profile_id, pr.display_name, p.effective_from
            from public.campus_membership_periods p
            join public.campus_profiles pr on pr.id = p.profile_id
           where p.kind = 'class' and p.class_id = p_class_id
             and p.effective_from <= p_date
             and (p.effective_to is null or p.effective_to > p_date)
           order by p.profile_id, p.effective_from desc
        ) x
       order by x.display_name, x.profile_id;
    return;
  end if;
  if (v_base is null or p_date < v_base) and p_date >= v_today - 1 and p_date <= v_today then
    return query
      select cm.profile_id, pr.display_name
        from public.campus_class_members cm
        join public.campus_profiles pr on pr.id = cm.profile_id
       where cm.class_id = p_class_id and cm.active
         and (cm.joined_at at time zone 'Asia/Shanghai')::date < p_date
       order by pr.display_name, cm.profile_id;
  end if;
end $body$;

create or replace function public.campus_my_team_roles_on(
  p_profile_id uuid,
  p_date date
) returns table(team_id uuid, role public.campus_member_role)
language plpgsql stable security definer set search_path = public, pg_temp
as $body$
declare
  v_base date := public.campus_history_baseline();
  v_today date := public.campus_shanghai_today();
  v_has_period boolean;
begin
  if p_profile_id is null or p_date is null then return; end if;
  select exists (
    select 1 from public.campus_membership_periods p
     where p.kind = 'team' and p.profile_id = p_profile_id
       and p.effective_from <= p_date
       and (p.effective_to is null or p.effective_to > p_date)
  ) into v_has_period;
  if v_has_period then
    return query
      select x.team_id, x.role
        from (
          select distinct on (p.team_id) p.team_id, p.role, p.effective_from
            from public.campus_membership_periods p
           where p.kind = 'team' and p.profile_id = p_profile_id
             and p.effective_from <= p_date
             and (p.effective_to is null or p.effective_to > p_date)
           order by p.team_id, p.effective_from desc
        ) x
       order by x.team_id;
    return;
  end if;
  if (v_base is null or p_date < v_base) and p_date >= v_today - 1 and p_date <= v_today then
    return query
      select m.team_id, m.role
        from public.campus_team_members m
       where m.profile_id = p_profile_id and m.active
         and (m.joined_at at time zone 'Asia/Shanghai')::date < p_date
       order by m.team_id;
  end if;
end $body$;

-- ---------- 4. 任务版本与当日分配 ----------
create or replace function public.campus_task_version_on(
  p_plan_id uuid,
  p_date date
) returns public.campus_task_plan_versions
language sql stable security definer set search_path = public, pg_temp
as $$
  select v.*
    from public.campus_task_plan_versions v
   where v.task_plan_id = p_plan_id
     and v.effective_on <= p_date
   order by v.effective_on desc
   limit 1
$$;

create or replace function public.campus_version_item(
  p_version public.campus_task_plan_versions,
  p_item_id uuid
) returns jsonb
language sql stable
as $$
  select x.value
    from jsonb_array_elements(coalesce(p_version.items, '[]'::jsonb)) x
   where x.value->>'id' = p_item_id::text
   limit 1
$$;

create or replace function public.campus_plan_recipients_on(
  p_plan_id uuid,
  p_date date
) returns table(profile_id uuid, display_name text)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_plan public.campus_task_plans%rowtype;
  v_ver public.campus_task_plan_versions%rowtype;
  v_base date := public.campus_history_baseline();
begin
  select * into v_plan from public.campus_task_plans p where p.id = p_plan_id;
  if v_plan.id is null then return; end if;
  if v_base is not null and p_date >= v_base then
    select * into v_ver from public.campus_task_version_on(p_plan_id, p_date);
  end if;

  if v_ver.id is null then
    if v_plan.scope = 'team' then
      return query select * from public.campus_team_students_on(v_plan.team_id, p_date);
    elsif v_plan.scope = 'class' then
      return query select * from public.campus_class_students_on(v_plan.class_id, p_date);
    else
      return query
        select s.profile_id, s.display_name
          from public.campus_team_students_on(v_plan.team_id, p_date) s
          join public.campus_task_recipients r
            on r.profile_id = s.profile_id and r.task_plan_id = v_plan.id;
    end if;
    return;
  end if;

  if v_ver.scope = 'team' then
    return query select * from public.campus_team_students_on(v_plan.team_id, p_date);
  elsif v_ver.scope = 'class' then
    return query select * from public.campus_class_students_on(v_ver.class_id, p_date);
  else
    return query
      select s.profile_id, s.display_name
        from public.campus_team_students_on(v_plan.team_id, p_date) s
       where s.profile_id = any(v_ver.recipients)
         and public.campus_class_id_on(v_plan.team_id, s.profile_id, p_date) = v_ver.class_id;
  end if;
end $$;

create or replace function public.campus_profile_assigned_on(
  p_task_plan_id uuid,
  p_profile_id uuid,
  p_date date
) returns boolean
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_plan public.campus_task_plans%rowtype;
  v_ver public.campus_task_plan_versions%rowtype;
  v_base date := public.campus_history_baseline();
  v_role public.campus_member_role;
begin
  if p_date is null or p_profile_id is null then return false; end if;
  select * into v_plan from public.campus_task_plans p where p.id = p_task_plan_id;
  if v_plan.id is null or v_plan.state = 'hidden' then return false; end if;
  if not exists (
    select 1 from public.campus_teams t where t.id = v_plan.team_id and not t.hidden
  ) then return false; end if;
  v_role := public.campus_team_role_on(v_plan.team_id, p_profile_id, p_date);
  if v_role is distinct from 'student' then return false; end if;

  if v_base is not null and p_date >= v_base then
    select * into v_ver from public.campus_task_version_on(p_task_plan_id, p_date);
  end if;

  if v_ver.id is not null then
    if v_ver.starts_on > p_date then return false; end if;
    if v_ver.scope = 'team' then return true; end if;
    if v_ver.scope = 'class' then
      return public.campus_class_id_on(v_plan.team_id, p_profile_id, p_date) = v_ver.class_id;
    end if;
    return p_profile_id = any(v_ver.recipients)
       and public.campus_class_id_on(v_plan.team_id, p_profile_id, p_date) = v_ver.class_id;
  end if;

  if v_plan.starts_on > p_date then return false; end if;
  if v_plan.scope = 'team' then return true; end if;
  if v_plan.scope = 'class' then
    return public.campus_class_id_on(v_plan.team_id, p_profile_id, p_date) = v_plan.class_id;
  end if;
  return exists (
    select 1 from public.campus_task_recipients r
     where r.task_plan_id = v_plan.id and r.profile_id = p_profile_id
  );
end $$;

-- 旧助手保留签名，改为“今天”的版本口径，供现有 RLS 继续使用。
create or replace function public.campus_profile_assigned_to_plan(
  p_task_plan_id uuid,
  p_profile_id uuid
) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select public.campus_profile_assigned_on(
    p_task_plan_id, p_profile_id, public.campus_shanghai_today()
  )
$$;

-- ---------- 4b. RLS 安全助手：按上海日有效周期，而不是现表 active ----------
-- 09 号脚本的这四个函数被 10 张表的策略直接调用。成员当天换组/退出/加入时，
-- 现表 active 已经翻转，但当天有效的仍是旧周期；若继续看 active，前端与 SQL
-- 历史显示旧组、PostgREST RLS 却立刻拒绝旧组，两者不一致。这里用原签名安全替换，
-- 只改判定口径：读取看当天有效周期，管理仍只认当天有效的 teacher/team_leader。
-- hidden 团队边界保持：非管理员一律不因历史身份获得隐藏团队权限。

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
         -- 团队创建当天，负责人自己的成员周期从次日起；leader_profile_id 是
         -- 团队所有权这一当前事实，允许创建者当天读写/管理自己的团队，不等到次日。
         (t.leader_profile_id = public.campus_my_profile_id()
          and 'team_leader' = any(p_roles))
         or public.campus_team_role_on(
              p_team_id, public.campus_my_profile_id(), public.campus_shanghai_today()
            ) = any(p_roles)
       )
  )
$$;

create or replace function public.campus_can_read_team(p_team_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select public.campus_is_system_admin()
      or public.campus_has_team_role(
           p_team_id, array['student','teacher','team_leader']::campus_member_role[]
         )
$$;

create or replace function public.campus_can_manage_team(p_team_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select public.campus_is_system_admin()
      or public.campus_has_team_role(
           p_team_id, array['teacher','team_leader']::campus_member_role[]
         )
$$;

create or replace function public.campus_can_read_profile(p_profile_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select p_profile_id = public.campus_my_profile_id()
      or public.campus_is_system_admin()
      or exists (
        select 1
          from public.campus_my_team_roles_on(
                 public.campus_my_profile_id(), public.campus_shanghai_today()
               ) mine
          join public.campus_teams t on t.id = mine.team_id and not t.hidden
         where exists (
           select 1
             from public.campus_team_members_on(
                    mine.team_id, public.campus_shanghai_today()
                  ) other
            where other.profile_id = p_profile_id
         )
      )
$$;

-- ---------- 5. 任务版本快照 ----------
create or replace function public.campus_capture_task_version(
  p_plan_id uuid,
  p_effective_on date,
  p_source text
) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_plan public.campus_task_plans%rowtype;
  v_items jsonb;
  v_recipients uuid[];
  v_id uuid;
begin
  select * into v_plan from public.campus_task_plans p where p.id = p_plan_id;
  if v_plan.id is null then raise exception 'task_plan_not_found'; end if;
  if p_effective_on is null then raise exception 'effective_date_required'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', i.id,
           'title', i.title,
           'deadline_time', to_char(i.deadline_time, 'HH24:MI'),
           'weekdays', to_jsonb(i.weekdays),
           'position', i.position
         ) order by i.position, i.id), '[]'::jsonb)
    into v_items
    from public.campus_task_items i
   where i.task_plan_id = p_plan_id and i.active;

  if v_plan.scope = 'selected_students' then
    select coalesce(array_agg(r.profile_id order by r.profile_id), array[]::uuid[])
      into v_recipients
      from public.campus_task_recipients r
     where r.task_plan_id = p_plan_id;
  else
    v_recipients := array[]::uuid[];
  end if;

  insert into public.campus_task_plan_versions(
    team_id, task_plan_id, effective_on, title, scope, class_id, starts_on,
    items, recipients, source, created_by
  ) values (
    v_plan.team_id, p_plan_id, p_effective_on, v_plan.title, v_plan.scope, v_plan.class_id,
    v_plan.starts_on, v_items, v_recipients, coalesce(p_source, 'save'),
    public.campus_my_profile_id()
  )
  on conflict (task_plan_id, effective_on) do update
    set title = excluded.title,
        scope = excluded.scope,
        class_id = excluded.class_id,
        starts_on = excluded.starts_on,
        items = excluded.items,
        recipients = excluded.recipients,
        source = excluded.source,
        updated_at = now()
  returning id into v_id;
  return v_id;
end $$;

-- ---------- 6. 成员周期触发器 ----------
create or replace function public.campus_open_team_period(
  p_team_id uuid,
  p_profile_id uuid,
  p_role public.campus_member_role,
  p_from date,
  p_source text
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_id uuid;
begin
  select p.id into v_id
    from public.campus_membership_periods p
   where p.kind = 'team' and p.team_id = p_team_id and p.profile_id = p_profile_id
     and (p.effective_to is null or p.effective_to = p_from)
   order by p.effective_from desc
   limit 1
   for update;
  if v_id is not null then
    update public.campus_membership_periods
       set role = p_role, effective_to = null, source = p_source, updated_at = now()
     where id = v_id;
  else
    insert into public.campus_membership_periods(
      kind, team_id, profile_id, role, effective_from, source
    ) values ('team', p_team_id, p_profile_id, p_role, p_from, p_source);
  end if;
end $$;

create or replace function public.campus_open_class_period(
  p_class_id uuid,
  p_profile_id uuid,
  p_from date,
  p_source text
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare v_id uuid;
begin
  select p.id into v_id
    from public.campus_membership_periods p
   where p.kind = 'class' and p.class_id = p_class_id and p.profile_id = p_profile_id
     and (p.effective_to is null or p.effective_to = p_from)
   order by p.effective_from desc
   limit 1
   for update;
  if v_id is not null then
    update public.campus_membership_periods
       set effective_to = null, source = p_source, updated_at = now()
     where id = v_id;
  else
    insert into public.campus_membership_periods(
      kind, class_id, profile_id, effective_from, source
    ) values ('class', p_class_id, p_profile_id, p_from, p_source);
  end if;
end $$;

create or replace function public.campus_close_team_periods(
  p_team_id uuid,
  p_profile_id uuid,
  p_date date
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
begin
  update public.campus_membership_periods
     set effective_to = p_date, updated_at = now()
   where kind = 'team' and team_id = p_team_id and profile_id = p_profile_id
     and effective_to is null and effective_from < p_date;
  delete from public.campus_membership_periods
   where kind = 'team' and team_id = p_team_id and profile_id = p_profile_id
     and effective_to is null and effective_from >= p_date;
end $$;

create or replace function public.campus_close_class_periods(
  p_class_id uuid,
  p_profile_id uuid,
  p_date date
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
begin
  update public.campus_membership_periods
     set effective_to = p_date, updated_at = now()
   where kind = 'class' and class_id = p_class_id and profile_id = p_profile_id
     and effective_to is null and effective_from < p_date;
  delete from public.campus_membership_periods
   where kind = 'class' and class_id = p_class_id and profile_id = p_profile_id
     and effective_to is null and effective_from >= p_date;
end $$;

create or replace function public.campus_track_team_period() returns trigger
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_profile uuid := coalesce(new.profile_id, old.profile_id);
  v_eff date := public.campus_period_effective_date();
begin
  perform 1 from public.campus_profiles where id = v_profile for update;
  if tg_op = 'DELETE' then
    if old.active then perform public.campus_close_team_periods(old.team_id, old.profile_id, v_eff); end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    if new.active then
      perform public.campus_open_team_period(new.team_id, new.profile_id, new.role, v_eff, 'trigger:insert');
    end if;
    return new;
  end if;
  if old.team_id is distinct from new.team_id
     or old.role is distinct from new.role
     or old.active is distinct from new.active then
    if old.active then
      perform public.campus_close_team_periods(old.team_id, old.profile_id, v_eff);
    end if;
    if new.active then
      perform public.campus_open_team_period(new.team_id, new.profile_id, new.role, v_eff,
        case when old.active then 'trigger:change' else 'trigger:reactivate' end);
    end if;
  end if;
  return new;
end $$;

create or replace function public.campus_track_class_period() returns trigger
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_profile uuid := coalesce(new.profile_id, old.profile_id);
  v_eff date := public.campus_period_effective_date();
begin
  perform 1 from public.campus_profiles where id = v_profile for update;
  if tg_op = 'DELETE' then
    if old.active then perform public.campus_close_class_periods(old.class_id, old.profile_id, v_eff); end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    if new.active then
      perform public.campus_open_class_period(new.class_id, new.profile_id, v_eff, 'trigger:insert');
    end if;
    return new;
  end if;
  if old.class_id is distinct from new.class_id
     or old.active is distinct from new.active then
    if old.active then
      perform public.campus_close_class_periods(old.class_id, old.profile_id, v_eff);
    end if;
    if new.active then
      perform public.campus_open_class_period(new.class_id, new.profile_id, v_eff,
        case when old.active then 'trigger:change' else 'trigger:reactivate' end);
    end if;
  end if;
  return new;
end $$;

drop trigger if exists campus_team_members_period_trigger on public.campus_team_members;
create trigger campus_team_members_period_trigger
after insert or update of active, role, team_id, joined_at, left_at on public.campus_team_members
for each row execute function public.campus_track_team_period();

drop trigger if exists campus_class_members_period_trigger on public.campus_class_members;
create trigger campus_class_members_period_trigger
after insert or update of active, class_id, joined_at, left_at on public.campus_class_members
for each row execute function public.campus_track_class_period();

-- ---------- 7. 基线：首次执行后的第一个完整上海自然日 ----------
do $$
declare
  v_first boolean;
  v_base date;
  v_seed date;
begin
  select not exists (select 1 from public.campus_history_settings where id) into v_first;
  insert into public.campus_history_settings(id, baseline_date)
  values (true, public.campus_shanghai_today() + 1)
  on conflict (id) do nothing;
  v_base := public.campus_history_baseline();
  v_seed := least(v_base, public.campus_shanghai_today());

  -- 只在首次建立基线时回填；重跑不新增、不覆盖历史。
  -- 版本和周期从部署当天开始，保证部署当天也能按“改动次日前”的旧规则读取。
  if not v_first then return; end if;

  insert into public.campus_task_plan_versions(
    team_id, task_plan_id, effective_on, title, scope, class_id, starts_on,
    items, recipients, source
  )
  select p.team_id, p.id, v_seed, p.title, p.scope, p.class_id, p.starts_on,
         coalesce((
           select jsonb_agg(jsonb_build_object(
                    'id', i.id,
                    'title', i.title,
                    'deadline_time', to_char(i.deadline_time, 'HH24:MI'),
                    'weekdays', to_jsonb(i.weekdays),
                    'position', i.position
                  ) order by i.position, i.id)
             from public.campus_task_items i
            where i.task_plan_id = p.id and i.active
         ), '[]'::jsonb),
         case when p.scope = 'selected_students' then
           coalesce((select array_agg(r.profile_id order by r.profile_id)
                       from public.campus_task_recipients r where r.task_plan_id = p.id),
                    array[]::uuid[])
         else array[]::uuid[] end,
         'baseline'
    from public.campus_task_plans p
   where not exists (
     select 1 from public.campus_task_plan_versions v where v.task_plan_id = p.id
   );

  insert into public.campus_membership_periods(
    kind, team_id, profile_id, role, effective_from, source
  )
  select 'team', m.team_id, m.profile_id, m.role, v_seed, 'baseline'
    from public.campus_team_members m
   where m.active
     and not exists (
       select 1 from public.campus_membership_periods p
        where p.kind = 'team' and p.team_id = m.team_id and p.profile_id = m.profile_id
          and p.effective_to is null
     );

  insert into public.campus_membership_periods(
    kind, class_id, profile_id, effective_from, source
  )
  select 'class', m.class_id, m.profile_id, v_seed, 'baseline'
    from public.campus_class_members m
   where m.active
     and not exists (
       select 1 from public.campus_membership_periods p
        where p.kind = 'class' and p.class_id = m.class_id and p.profile_id = m.profile_id
          and p.effective_to is null
     );
end $$;

-- ---------- 8. 保存任务：写版本，不提前覆盖今天 ----------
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

-- ---------- 9. 提交打卡：按打卡日的版本与当日 00:00 成员关系 ----------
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
  v_ver public.campus_task_plan_versions%rowtype;
  v_rule jsonb;
  v_weekdays smallint[];
  v_title text;
  v_deadline time;
  v_starts date;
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
   where ti.id = p_task_item_id;
  if v_item.id is null then raise exception 'task_item_not_found'; end if;
  select p.* into v_plan from public.campus_task_plans p where p.id = v_item.task_plan_id;
  if v_plan.id is null or v_plan.state <> 'active' then raise exception 'task_not_active'; end if;
  if not exists (select 1 from public.campus_teams t where t.id = v_plan.team_id and not t.hidden) then
    raise exception 'team_not_found';
  end if;

  select * into v_ver from public.campus_task_version_on(v_plan.id, p_checkin_date);
  if v_ver.id is not null then
    v_rule := public.campus_version_item(v_ver, p_task_item_id);
    if v_rule is null then raise exception 'task_item_not_found'; end if;
    v_starts := v_ver.starts_on;
    v_title := v_rule->>'title';
    v_deadline := (v_rule->>'deadline_time')::time;
    select array_agg(x.value::smallint) into v_weekdays
      from jsonb_array_elements_text(v_rule->'weekdays') x;
  else
    if not v_item.active then raise exception 'task_item_not_found'; end if;
    v_starts := v_plan.starts_on;
    v_title := v_item.title;
    v_deadline := v_item.deadline_time;
    v_weekdays := v_item.weekdays;
  end if;

  if p_checkin_date < v_starts
     or p_checkin_date > public.campus_shanghai_today() then raise exception 'checkin_date_invalid'; end if;
  if not extract(isodow from p_checkin_date)::smallint = any(v_weekdays) then raise exception 'not_scheduled_day'; end if;
  if not public.campus_profile_assigned_on(v_plan.id, v_profile, p_checkin_date) then raise exception 'not_task_recipient'; end if;
  v_due := (p_checkin_date + v_deadline) at time zone 'Asia/Shanghai';
  if v_submitted > v_due + interval '24 hours' then raise exception 'checkin_window_closed'; end if;
  v_late := greatest(0, floor(extract(epoch from (v_submitted - v_due)))::integer);
  v_team := v_plan.team_id;

  insert into public.campus_checkins(team_id, task_item_id, profile_id, checkin_date, task_title, due_at,
                                      submitted_at, state, late_seconds)
  values (v_team, v_item.id, v_profile, p_checkin_date, v_title, v_due, v_submitted,
          case when v_late > 0 then 'late'::public.campus_checkin_state else 'on_time'::public.campus_checkin_state end,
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

-- ---------- 9b. 当天学生名单（与任务分配同一日口径） ----------
drop function if exists public.campus_team_roster(uuid, date);
create function public.campus_team_roster(
  p_team_id uuid,
  p_date date default null
) returns table(profile_id uuid, display_name text, class_id uuid)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_profile uuid := public.campus_my_profile_id();
  v_today date := public.campus_shanghai_today();
  v_date date := coalesce(p_date, v_today);
  v_manager boolean := public.campus_is_system_admin() or public.campus_can_manage_team(p_team_id);
begin
  if p_team_id is null then raise exception 'team_required'; end if;
  if v_date > v_today then raise exception 'date_out_of_scope'; end if;
  if not v_manager and v_date < v_today - 1 then raise exception 'date_out_of_scope'; end if;
  if not v_manager and public.campus_team_role_on(p_team_id, v_profile, v_today) is null then
    raise exception 'team_access_denied';
  end if;
  if not v_manager and not exists (
    select 1 from public.campus_teams t where t.id = p_team_id and not t.hidden
  ) then raise exception 'team_access_denied'; end if;
  return query select s.profile_id, s.display_name,
    public.campus_class_id_on(p_team_id, s.profile_id, v_date)
    from public.campus_team_students_on(p_team_id, v_date) s;
end $$;

-- ---------- 9c. 有效身份与团队上下文（只返回本人可见范围） ----------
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
             'account_type', p.account_type, 'active', p.active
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
         t.leader_profile_id = v_profile
         or exists (
           select 1 from jsonb_array_elements(v_memberships) e
            where (e.value->>'team_id')::uuid = t.id
         )
       );
    v_memberships := v_memberships || coalesce((
      select jsonb_agg(jsonb_build_object('team_id', t.id, 'role', 'team_leader') order by t.id)
        from public.campus_teams t
       where t.leader_profile_id = v_profile and not t.hidden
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

create or replace function public.campus_team_context(
  p_team_id uuid,
  p_date date default null
) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $body$
declare
  v_profile uuid := public.campus_my_profile_id();
  v_admin boolean := public.campus_is_system_admin();
  v_today date := public.campus_shanghai_today();
  v_date date := coalesce(p_date, v_today);
  v_members jsonb := '[]'::jsonb;
  v_classes jsonb := '[]'::jsonb;
begin
  if p_team_id is null then raise exception 'team_required'; end if;
  if v_date > v_today then raise exception 'date_out_of_scope'; end if;
  if not v_admin and v_date < v_today - 1 then raise exception 'date_out_of_scope'; end if;
  if not v_admin and not exists (
    select 1 from public.campus_teams t where t.id = p_team_id and not t.hidden
  ) then raise exception 'team_access_denied'; end if;
  if not v_admin
     and public.campus_can_manage_team(p_team_id) is not true
     and public.campus_team_role_on(p_team_id, v_profile, v_today) is null then
    raise exception 'team_access_denied';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'profile_id', m.profile_id,
           'display_name', m.display_name,
           'role', m.role,
           'class_id', public.campus_class_id_on(p_team_id, m.profile_id, v_date)
         ) order by m.display_name, m.profile_id), '[]'::jsonb)
    into v_members
    from public.campus_team_members_on(p_team_id, v_date) m;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id, 'name', c.name, 'class_code', c.class_code
         ) order by c.name, c.id), '[]'::jsonb)
    into v_classes
    from public.campus_classes c
   where c.team_id = p_team_id and c.active;

  return jsonb_build_object('team_id', p_team_id, 'members', v_members, 'classes', v_classes);
end $body$;

-- ---------- 10. 当天任务板（学生读取与前端渲染的唯一规则来源） ----------
create or replace function public.campus_task_board(
  p_team_id uuid,
  p_date date default null
) returns setof jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_profile uuid := public.campus_my_profile_id();
  v_today date := public.campus_shanghai_today();
  v_date date := coalesce(p_date, v_today);
  v_manager boolean := public.campus_is_system_admin() or public.campus_can_manage_team(p_team_id);
  v_role public.campus_member_role;
  v_plan public.campus_task_plans%rowtype;
  v_ver public.campus_task_plan_versions%rowtype;
  v_items jsonb;
  v_recipients jsonb;
  v_recipient_rows jsonb;
  v_pending date;
  v_pending_title text;
begin
  if p_team_id is null then raise exception 'team_required'; end if;
  if v_date > v_today then raise exception 'date_out_of_scope'; end if;
  if not v_manager and v_date < v_today - 1 then raise exception 'date_out_of_scope'; end if;
  v_role := public.campus_team_role_on(p_team_id, v_profile, v_today);
  if not v_manager and v_role in ('teacher', 'team_leader') then v_manager := true; end if;
  if not v_manager and v_role is null then raise exception 'team_access_denied'; end if;
  if not v_manager and not exists (
    select 1 from public.campus_teams t where t.id = p_team_id and not t.hidden
  ) then raise exception 'team_access_denied'; end if;

  for v_plan in
    select p.* from public.campus_task_plans p
     where p.team_id = p_team_id and p.state = 'active'
     order by p.created_at, p.id
  loop
    select * into v_ver from public.campus_task_version_on(v_plan.id, v_date);
    if v_ver.id is null then
      -- 兼容首次部署当天或缺失快照；基线前的操作仍按现表。
      v_items := coalesce((
        select jsonb_agg(jsonb_build_object(
                 'id', i.id, 'title', i.title,
                 'deadline_time', to_char(i.deadline_time, 'HH24:MI'),
                 'weekdays', to_jsonb(i.weekdays), 'position', i.position
               ) order by i.position, i.id)
          from public.campus_task_items i
         where i.task_plan_id = v_plan.id and i.active
      ), '[]'::jsonb);
    else
      if v_ver.starts_on > v_date then continue; end if;
      v_items := v_ver.items;
    end if;

    if not v_manager and not public.campus_profile_assigned_on(v_plan.id, v_profile, v_date) then
      continue;
    end if;

    select coalesce(jsonb_agg(to_jsonb(r.profile_id) order by r.profile_id), '[]'::jsonb),
           coalesce(jsonb_agg(jsonb_build_object('profile_id', r.profile_id, 'display_name', r.display_name)
                              order by r.profile_id), '[]'::jsonb)
      into v_recipients, v_recipient_rows
      from public.campus_plan_recipients_on(v_plan.id, v_date) r;

    select v.effective_on, v.title
      into v_pending, v_pending_title
      from public.campus_task_plan_versions v
     where v.task_plan_id = v_plan.id and v.effective_on > v_date
     order by v.effective_on
     limit 1;

    return next jsonb_build_object(
      'id', v_plan.id,
      'team_id', v_plan.team_id,
      'title', case when v_ver.id is not null then v_ver.title else v_plan.title end,
      'scope', case when v_ver.id is not null then v_ver.scope else v_plan.scope end,
      'class_id', case when v_ver.id is not null then v_ver.class_id else v_plan.class_id end,
      'starts_on', case when v_ver.id is not null then v_ver.starts_on else v_plan.starts_on end,
      'state', v_plan.state,
      'effective_on', v_ver.effective_on,
      'pending_from', v_pending,
      'pending_title', v_pending_title,
      'items', v_items,
      'recipient_ids', v_recipients,
      'recipients', v_recipient_rows
    );
  end loop;
end $$;

-- ---------- 11. 报表：基线后应打卡明细 ----------
create or replace function public.campus_report_expected_rows(
  p_team_id uuid,
  p_start date,
  p_end date,
  p_class_id uuid default null,
  p_profile_id uuid default null
) returns table(
  checkin_date date,
  profile_id uuid,
  display_name text,
  class_id uuid,
  class_name text,
  task_plan_id uuid,
  task_item_id uuid,
  task_title text,
  item_title text,
  due_at timestamptz,
  checkin_id uuid,
  state public.campus_checkin_state,
  late_seconds integer,
  submitted_at timestamptz,
  done boolean
)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_base date := public.campus_history_baseline();
  v_date date;
  v_plan record;
  v_item jsonb;
  v_week smallint[];
  v_due timestamptz;
  v_term timestamptz;
  v_member record;
  v_class uuid;
  v_class_name text;
  v_check record;
begin
  if p_start is null or p_end is null or v_base is null or p_end < v_base then return; end if;
  for v_date in
    select g::date from generate_series(greatest(p_start, v_base), p_end, interval '1 day') g
  loop
    for v_plan in
      select p.id plan_id, p.team_id, p.withdrawn_at, p.ended_at, p.hidden_at,
             v.title, v.scope, v.class_id, v.starts_on, v.items
        from public.campus_task_plans p
        join lateral (select * from public.campus_task_version_on(p.id, v_date)) v on true
       where p.team_id = p_team_id and v.starts_on <= v_date
       order by p.created_at, p.id
    loop
      v_term := least(v_plan.withdrawn_at, v_plan.ended_at, v_plan.hidden_at);
      for v_item in select value from jsonb_array_elements(coalesce(v_plan.items, '[]'::jsonb))
      loop
        select array_agg(x.value::smallint) into v_week
          from jsonb_array_elements_text(v_item->'weekdays') x;
        if extract(isodow from v_date)::smallint = any(v_week) then
          v_due := (v_date + (v_item->>'deadline_time')::time) at time zone 'Asia/Shanghai';
          if v_term is null or v_due <= v_term then
            for v_member in
              select * from public.campus_plan_recipients_on(v_plan.plan_id, v_date) r
               where p_profile_id is null or r.profile_id = p_profile_id
            loop
              v_class := public.campus_class_id_on(v_plan.team_id, v_member.profile_id, v_date);
              select c.name into v_class_name from public.campus_classes c where c.id = v_class;
              if p_class_id is null or v_class = p_class_id then
                select ck.id, ck.state, ck.late_seconds, ck.submitted_at
                  into v_check
                  from public.campus_checkins ck
                 where ck.task_item_id = (v_item->>'id')::uuid
                   and ck.profile_id = v_member.profile_id
                   and ck.checkin_date = v_date;
                return query select
                  v_date, v_member.profile_id, v_member.display_name, v_class, v_class_name,
                  v_plan.plan_id, (v_item->>'id')::uuid, v_plan.title, v_item->>'title', v_due,
                  v_check.id, v_check.state, v_check.late_seconds, v_check.submitted_at,
                  (v_check.id is not null);
              end if;
            end loop;
          end if;
        end if;
      end loop;
    end loop;
  end loop;
end $$;

-- ---------- 12. 报表汇总：基线前事实 / 基线后完整统计 ----------
create or replace function public.campus_report_overview(
  p_team_id uuid,
  p_start date,
  p_end date,
  p_class_id uuid default null,
  p_profile_id uuid default null
) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_base date := public.campus_history_baseline();
  v_complete_start date;
  v_incomplete_end date;
  v_complete jsonb;
  v_incomplete jsonb;
  v_segments jsonb := '[]'::jsonb;
  v_expected int := 0;
  v_done int := 0;
  v_missing int := 0;
  v_late int := 0;
  v_plans jsonb;
  v_facts int := 0;
  v_fact_students int := 0;
  v_fact_days int := 0;
begin
  if p_start is null or p_end is null or p_end < p_start or (p_end - p_start) > 91 then
    raise exception 'report_range_invalid';
  end if;
  if not (public.campus_is_system_admin() or public.campus_can_manage_team(p_team_id)) then
    raise exception 'team_manager_required';
  end if;
  if p_class_id is not null and not exists (
    select 1 from public.campus_classes c where c.id = p_class_id and c.team_id = p_team_id
  ) then raise exception 'class_not_found'; end if;
  if p_profile_id is not null and not exists (
    select 1 from public.campus_profiles p where p.id = p_profile_id
  ) then raise exception 'profile_not_found'; end if;

  v_complete_start := greatest(p_start, v_base);
  v_incomplete_end := least(p_end, v_base - 1);

  if p_end >= v_base then
    select count(*), count(*) filter (where r.done), count(*) filter (where not r.done),
           count(*) filter (where r.done and r.state = 'late')
      into v_expected, v_done, v_missing, v_late
      from public.campus_report_expected_rows(p_team_id, p_start, p_end, p_class_id, p_profile_id) r;

    select coalesce(jsonb_agg(jsonb_build_object(
             'plan_id', x.task_plan_id,
             'title', x.task_title,
             'expected', x.expected,
             'done', x.done,
             'missing', x.expected - x.done,
             'late', x.late
           ) order by x.task_title, x.task_plan_id), '[]'::jsonb)
      into v_plans
      from (
        select r.task_plan_id, max(r.task_title) task_title,
               count(*)::int expected,
               count(*) filter (where r.done)::int done,
               count(*) filter (where r.done and r.state = 'late')::int late
          from public.campus_report_expected_rows(p_team_id, p_start, p_end, p_class_id, p_profile_id) r
         group by r.task_plan_id
      ) x;

    v_complete := jsonb_build_object(
      'from', v_complete_start, 'to', p_end,
      'expected', v_expected, 'done', v_done, 'missing', v_missing,
      'late_count', v_late, 'plans', v_plans
    );
    v_segments := v_segments || jsonb_build_array(jsonb_build_object(
      'from', v_complete_start, 'to', p_end, 'complete', true
    ));
  end if;

  if p_start < v_base then
    select count(*), count(distinct c.profile_id), count(distinct c.checkin_date)
      into v_facts, v_fact_students, v_fact_days
      from public.campus_checkins c
     where c.team_id = p_team_id
       and c.checkin_date between p_start and v_incomplete_end
       and (p_class_id is null or public.campus_class_id_historical(c.team_id, c.profile_id, c.checkin_date) = p_class_id)
       and (p_profile_id is null or c.profile_id = p_profile_id);
    v_incomplete := jsonb_build_object(
      'from', p_start, 'to', v_incomplete_end,
      'facts', v_facts, 'students', v_fact_students, 'days', v_fact_days,
      'class_attribution', case when p_class_id is null then 'unfiltered' else 'incomplete' end
    );
    v_segments := jsonb_build_array(jsonb_build_object(
      'from', p_start, 'to', v_incomplete_end, 'complete', false
    )) || v_segments;
  end if;

  return jsonb_build_object(
    'team_id', p_team_id,
    'start', p_start,
    'end', p_end,
    'baseline', v_base,
    'segments', v_segments,
    'complete', v_complete,
    'incomplete', v_incomplete
  );
end $$;

-- ---------- 13. 报表明细：成对游标、稳定唯一排序 ----------
create or replace function public.campus_report_rows(
  p_team_id uuid,
  p_start date,
  p_end date,
  p_class_id uuid default null,
  p_profile_id uuid default null,
  p_kind text default null,
  p_cursor_date date default null,
  p_cursor_key text default null,
  p_page_size integer default 200
) returns table(
  row_date date,
  row_key text,
  kind text,
  profile_id uuid,
  display_name text,
  class_id uuid,
  class_name text,
  task_plan_id uuid,
  task_item_id uuid,
  task_title text,
  item_title text,
  state public.campus_checkin_state,
  late_seconds integer,
  submitted_at timestamptz,
  complete boolean
)
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_base date := public.campus_history_baseline();
  v_limit integer := least(greatest(coalesce(p_page_size, 200), 1), 500);
begin
  if p_start is null or p_end is null or p_end < p_start or (p_end - p_start) > 91 then
    raise exception 'report_range_invalid';
  end if;
  if (p_cursor_date is null) <> (p_cursor_key is null) then
    raise exception 'report_cursor_invalid';
  end if;
  if p_kind is not null and p_kind not in ('done', 'late', 'missing', 'fact') then
    raise exception 'report_kind_invalid';
  end if;
  if not (public.campus_is_system_admin() or public.campus_can_manage_team(p_team_id)) then
    raise exception 'team_manager_required';
  end if;
  if p_class_id is not null and not exists (
    select 1 from public.campus_classes c where c.id = p_class_id and c.team_id = p_team_id
  ) then raise exception 'class_not_found'; end if;

  return query
  with expected as (
    select * from public.campus_report_expected_rows(p_team_id, p_start, p_end, p_class_id, p_profile_id)
  ),
  complete_rows as (
    select e.checkin_date as r_date,
           'e:' || e.task_item_id::text || ':' || e.profile_id::text as r_key,
           case when e.checkin_id is null then 'missing'
                when e.state = 'late' then 'late' else 'done' end as r_kind,
           e.profile_id as r_profile, e.display_name as r_name,
           e.class_id as r_class, e.class_name as r_class_name,
           e.task_plan_id as r_plan, e.task_item_id as r_item,
           e.task_title as r_task_title, e.item_title as r_item_title,
           e.state as r_state, e.late_seconds as r_late, e.submitted_at as r_submitted,
           true as r_complete
      from expected e
  ),
  fact_rows as (
    select c.checkin_date as r_date,
           'f:' || c.id::text as r_key,
           'fact'::text as r_kind,
           c.profile_id as r_profile, pr.display_name as r_name,
           x.class_id as r_class,
           case when x.class_id is null then '历史未知' else cl.name end as r_class_name,
           null::uuid as r_plan, c.task_item_id as r_item,
           c.task_title as r_task_title, c.task_title as r_item_title,
           c.state as r_state, c.late_seconds as r_late, c.submitted_at as r_submitted,
           false as r_complete
      from public.campus_checkins c
      join public.campus_profiles pr on pr.id = c.profile_id
      left join lateral (
        select public.campus_class_id_historical(c.team_id, c.profile_id, c.checkin_date) as class_id
      ) x on true
      left join public.campus_classes cl on cl.id = x.class_id
     where v_base is not null
       and c.team_id = p_team_id
       and c.checkin_date between p_start and least(p_end, v_base - 1)
       and (p_class_id is null or x.class_id = p_class_id)
       and (p_profile_id is null or c.profile_id = p_profile_id)
  ),
  all_rows as (
    select * from complete_rows
    union all
    select * from fact_rows
  )
  select a.r_date, a.r_key, a.r_kind, a.r_profile, a.r_name, a.r_class, a.r_class_name,
         a.r_plan, a.r_item, a.r_task_title, a.r_item_title, a.r_state, a.r_late, a.r_submitted,
         a.r_complete
    from all_rows a
   where (p_kind is null or a.r_kind = p_kind)
     and (p_cursor_date is null or (a.r_date, a.r_key) > (p_cursor_date, p_cursor_key))
   order by a.r_date, a.r_key
   limit v_limit;
end $$;

-- ---------- 14. 权限：历史表客户端不可直接读写 ----------
alter table public.campus_history_settings enable row level security;
alter table public.campus_task_plan_versions enable row level security;
alter table public.campus_membership_periods enable row level security;

revoke all on public.campus_history_settings,
  public.campus_task_plan_versions,
  public.campus_membership_periods from public, anon, authenticated;

revoke all on function public.campus_shanghai_today() from public, anon, authenticated;
revoke all on function public.campus_history_baseline() from public, anon, authenticated;
revoke all on function public.campus_period_effective_date() from public, anon, authenticated;
revoke all on function public.campus_team_role_on(uuid, uuid, date) from public, anon, authenticated;
revoke all on function public.campus_class_id_on(uuid, uuid, date) from public, anon, authenticated;
revoke all on function public.campus_class_id_historical(uuid, uuid, date) from public, anon, authenticated;
revoke all on function public.campus_team_members_on(uuid, date) from public, anon, authenticated;
revoke all on function public.campus_my_team_roles_on(uuid, date) from public, anon, authenticated;
revoke all on function public.campus_team_students_on(uuid, date) from public, anon, authenticated;
revoke all on function public.campus_class_students_on(uuid, date) from public, anon, authenticated;
revoke all on function public.campus_task_version_on(uuid, date) from public, anon, authenticated;
revoke all on function public.campus_version_item(public.campus_task_plan_versions, uuid) from public, anon, authenticated;
revoke all on function public.campus_plan_recipients_on(uuid, date) from public, anon, authenticated;
revoke all on function public.campus_profile_assigned_on(uuid, uuid, date) from public, anon, authenticated;
revoke all on function public.campus_capture_task_version(uuid, date, text) from public, anon, authenticated;
revoke all on function public.campus_open_team_period(uuid, uuid, public.campus_member_role, date, text) from public, anon, authenticated;
revoke all on function public.campus_open_class_period(uuid, uuid, date, text) from public, anon, authenticated;
revoke all on function public.campus_close_team_periods(uuid, uuid, date) from public, anon, authenticated;
revoke all on function public.campus_close_class_periods(uuid, uuid, date) from public, anon, authenticated;
revoke all on function public.campus_track_team_period() from public, anon, authenticated;
revoke all on function public.campus_track_class_period() from public, anon, authenticated;
revoke all on function public.campus_report_expected_rows(uuid, date, date, uuid, uuid) from public, anon, authenticated;

revoke all on function public.campus_my_context(date) from public, anon;
revoke all on function public.campus_team_context(uuid, date) from public, anon;
revoke all on function public.campus_team_roster(uuid, date) from public, anon;
revoke all on function public.campus_task_board(uuid, date) from public, anon;
revoke all on function public.campus_report_overview(uuid, date, date, uuid, uuid) from public, anon;
revoke all on function public.campus_report_rows(uuid, date, date, uuid, uuid, text, date, text, integer) from public, anon;

grant execute on function public.campus_my_context(date) to authenticated;
grant execute on function public.campus_team_context(uuid, date) to authenticated;
grant execute on function public.campus_team_roster(uuid, date) to authenticated;
grant execute on function public.campus_task_board(uuid, date) to authenticated;
grant execute on function public.campus_report_overview(uuid, date, date, uuid, uuid) to authenticated;
grant execute on function public.campus_report_rows(uuid, date, date, uuid, uuid, text, date, text, integer) to authenticated;

commit;
