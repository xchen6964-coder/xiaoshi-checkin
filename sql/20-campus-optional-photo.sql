-- 小事打卡 · 第 20 步：子打卡可选「不用图片，点一下完成」
--
-- 背景：原来所有子打卡都必须上传 1–3 张图片。现在每个子打卡可以单独设置是否要求图片；
--       不要求图片的项目，学生点「完成」即可，后台仍写一条 campus_checkins 记录（无照片）。
--
-- 本文件：
--   1. campus_task_items 增加 requires_photo（默认 true，老数据保持必须交图）
--   2. 任务版本快照带上 requires_photo
--   3. campus_save_task_plan 按子项保存该开关
--   4. campus_submit_checkin 允许 0 张图，但要求图片的项目仍强制至少 1 张
--
-- 执行顺序：19 之后。可重复跑。

begin;

alter table public.campus_task_items
  add column if not exists requires_photo boolean not null default true;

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
           'requires_photo', i.requires_photo,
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
      insert into public.campus_task_items(task_plan_id, title, deadline_time, weekdays, position, requires_photo)
      values (v_plan_id, btrim(v_item->>'title'), (v_item->>'deadline_time')::time, v_weekdays, v_count - 1,
              coalesce((v_item->>'requires_photo')::boolean, true))
      returning id into v_item_id;
    else
      update public.campus_task_items
         set title = btrim(v_item->>'title'), deadline_time = (v_item->>'deadline_time')::time,
             weekdays = v_weekdays, position = v_count - 1, active = true, updated_at = now(),
             requires_photo = coalesce((v_item->>'requires_photo')::boolean, true)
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
  v_requires boolean := true;
begin
  if v_profile is null or not exists (
    select 1 from public.campus_profiles p where p.id = v_profile and p.account_type = 'student' and p.active
  ) then raise exception 'student_only'; end if;
  if jsonb_typeof(p_photos) <> 'array' or jsonb_array_length(p_photos) not between 0 and 3 then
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

  v_requires := case when v_ver.id is not null then coalesce((v_rule->>'requires_photo')::boolean, true)
                      else coalesce(v_item.requires_photo, true) end;
  if v_requires and jsonb_array_length(p_photos) < 1 then raise exception 'photo_required'; end if;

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
                 'weekdays', to_jsonb(i.weekdays), 'position', i.position, 'requires_photo', i.requires_photo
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

revoke all on function public.campus_capture_task_version(uuid, date, text) from public, anon;
revoke all on function public.campus_save_task_plan(uuid, uuid, text, text, uuid, date, uuid[], jsonb) from public, anon;
revoke all on function public.campus_submit_checkin(uuid, date, jsonb) from public, anon;
revoke all on function public.campus_task_board(uuid, date) from public, anon;
grant execute on function public.campus_save_task_plan(uuid, uuid, text, text, uuid, date, uuid[], jsonb) to authenticated;
grant execute on function public.campus_submit_checkin(uuid, date, jsonb) to authenticated;

commit;
