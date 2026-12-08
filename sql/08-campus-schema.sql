-- 校园团队版：新增独立数据模型，不改变旧版 groups/users/tasks/checkins 的含义。
-- 执行顺序：完成旧版 01–07 后，依次执行本版 08、09、10；Vault/pg_net 清理见 11。

begin;

do $$ begin
  create type campus_account_type as enum ('student', 'teacher', 'team_leader');
exception when duplicate_object then null; end $$;

do $$ begin
  create type campus_invite_type as enum ('student', 'teacher', 'team_leader');
exception when duplicate_object then null; end $$;

do $$ begin
  create type campus_member_role as enum ('student', 'teacher', 'team_leader');
exception when duplicate_object then null; end $$;

do $$ begin
  create type campus_task_scope as enum ('team', 'class', 'selected_students');
exception when duplicate_object then null; end $$;

do $$ begin
  create type campus_task_state as enum ('active', 'withdrawn', 'ended', 'hidden');
exception when duplicate_object then null; end $$;

do $$ begin
  create type campus_checkin_state as enum ('on_time', 'late');
exception when duplicate_object then null; end $$;

create table if not exists campus_profiles (
  id            uuid primary key default gen_random_uuid(),
  auth_uid      text not null unique,
  display_name  text not null check (char_length(btrim(display_name)) between 1 and 80),
  account_type  campus_account_type not null,
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- 仅由部署维护人通过 SQL Editor / service role 维护，不开放客户端写权限。
create table if not exists campus_system_admins (
  auth_uid    text primary key,
  created_at  timestamptz not null default now()
);

create table if not exists campus_teams (
  id                 uuid primary key default gen_random_uuid(),
  name               text not null check (char_length(btrim(name)) between 1 and 80),
  team_code          text not null unique,
  leader_profile_id  uuid not null references campus_profiles(id) on delete restrict,
  hidden             boolean not null default false,
  hidden_at          timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

create index if not exists campus_teams_leader_idx on campus_teams (leader_profile_id, hidden);

create table if not exists campus_team_members (
  id             uuid primary key default gen_random_uuid(),
  team_id        uuid not null references campus_teams(id) on delete cascade,
  profile_id     uuid not null references campus_profiles(id) on delete cascade,
  role           campus_member_role not null,
  active         boolean not null default true,
  joined_at      timestamptz not null default now(),
  left_at        timestamptz,
  unique (team_id, profile_id)
);

create index if not exists campus_team_members_profile_idx on campus_team_members (profile_id, active);
create index if not exists campus_team_members_team_idx on campus_team_members (team_id, role, active);
create unique index if not exists campus_one_active_student_team_idx
  on campus_team_members (profile_id) where role = 'student' and active;
create unique index if not exists campus_one_active_leader_team_idx
  on campus_team_members (profile_id) where role = 'team_leader' and active;

create table if not exists campus_invite_codes (
  id           uuid primary key default gen_random_uuid(),
  code         text not null unique,
  invite_type  campus_invite_type not null,
  team_id      uuid references campus_teams(id) on delete restrict,
  max_uses     integer not null check (max_uses > 0),
  used_count   integer not null default 0 check (used_count >= 0 and used_count <= max_uses),
  expires_at   timestamptz,
  revoked_at   timestamptz,
  created_by   text not null,
  created_at   timestamptz not null default now(),
  check (
    (invite_type = 'teacher' and team_id is not null)
    or (invite_type <> 'teacher' and team_id is null)
  )
);

create index if not exists campus_invite_created_idx on campus_invite_codes (created_at desc);
create index if not exists campus_invite_team_idx on campus_invite_codes (team_id) where team_id is not null;

-- 按 Auth UID 对无效邀请码请求限速，避免小范围管理员邀请码被反复猜测。
create table if not exists campus_invite_attempts (
  auth_uid          text primary key,
  window_started_at timestamptz not null default now(),
  failed_count      integer not null default 0 check (failed_count >= 0),
  locked_until      timestamptz
);

create table if not exists campus_classes (
  id             uuid primary key default gen_random_uuid(),
  team_id        uuid not null references campus_teams(id) on delete cascade,
  name           text not null check (char_length(btrim(name)) between 1 and 80),
  class_code     text not null unique,
  created_by     uuid not null references campus_profiles(id) on delete restrict,
  active         boolean not null default true,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (team_id, name)
);

create index if not exists campus_classes_team_idx on campus_classes (team_id, active, name);

create table if not exists campus_class_members (
  id          uuid primary key default gen_random_uuid(),
  class_id    uuid not null references campus_classes(id) on delete cascade,
  profile_id  uuid not null references campus_profiles(id) on delete cascade,
  active      boolean not null default true,
  joined_at   timestamptz not null default now(),
  left_at     timestamptz,
  unique (class_id, profile_id)
);

create index if not exists campus_class_members_profile_idx on campus_class_members (profile_id, active);
create unique index if not exists campus_one_active_class_idx
  on campus_class_members (profile_id) where active;

create table if not exists campus_task_plans (
  id             uuid primary key default gen_random_uuid(),
  team_id        uuid not null references campus_teams(id) on delete cascade,
  title          text not null check (char_length(btrim(title)) between 1 and 120),
  scope          campus_task_scope not null,
  class_id       uuid references campus_classes(id) on delete restrict,
  state          campus_task_state not null default 'active',
  starts_on      date not null default ((now() at time zone 'Asia/Shanghai')::date),
  created_by     uuid not null references campus_profiles(id) on delete restrict,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  ended_at       timestamptz,
  withdrawn_at   timestamptz,
  hidden_at      timestamptz,
  check (
    (scope = 'team' and class_id is null)
    or (scope in ('class', 'selected_students') and class_id is not null)
  )
);

create index if not exists campus_task_plans_team_idx on campus_task_plans (team_id, state, starts_on desc);
create index if not exists campus_task_plans_class_idx on campus_task_plans (class_id, state) where class_id is not null;

create table if not exists campus_task_recipients (
  task_plan_id  uuid not null references campus_task_plans(id) on delete cascade,
  profile_id    uuid not null references campus_profiles(id) on delete cascade,
  created_at    timestamptz not null default now(),
  primary key (task_plan_id, profile_id)
);

create table if not exists campus_task_items (
  id             uuid primary key default gen_random_uuid(),
  task_plan_id   uuid not null references campus_task_plans(id) on delete cascade,
  title          text not null check (char_length(btrim(title)) between 1 and 120),
  deadline_time  time not null,
  weekdays       smallint[] not null,
  position       integer not null default 0,
  active         boolean not null default true,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  check (cardinality(weekdays) between 1 and 7),
  check (array_position(weekdays, null) is null),
  check (weekdays <@ array[1,2,3,4,5,6,7]::smallint[])
);

create index if not exists campus_task_items_plan_idx on campus_task_items (task_plan_id, active, position);

create table if not exists campus_checkins (
  id                uuid primary key default gen_random_uuid(),
  team_id           uuid not null references campus_teams(id) on delete cascade,
  task_item_id      uuid not null references campus_task_items(id) on delete cascade,
  profile_id        uuid not null references campus_profiles(id) on delete cascade,
  checkin_date      date not null,
  task_title        text not null,
  due_at            timestamptz not null,
  submitted_at      timestamptz not null default now(),
  state             campus_checkin_state not null,
  late_seconds      integer not null default 0 check (late_seconds >= 0),
  created_at        timestamptz not null default now(),
  unique (task_item_id, profile_id, checkin_date)
);

create index if not exists campus_checkins_team_date_idx on campus_checkins (team_id, checkin_date desc);
create index if not exists campus_checkins_profile_date_idx on campus_checkins (profile_id, checkin_date desc);
create index if not exists campus_checkins_task_idx on campus_checkins (task_item_id, checkin_date);

create table if not exists campus_checkin_photos (
  id           uuid primary key default gen_random_uuid(),
  checkin_id   uuid not null references campus_checkins(id) on delete cascade,
  path         text not null unique,
  thumb_path   text unique,
  width        integer check (width is null or width > 0),
  height       integer check (height is null or height > 0),
  bytes        integer check (bytes is null or bytes > 0),
  created_at   timestamptz not null default now()
);

create index if not exists campus_checkin_photos_checkin_idx on campus_checkin_photos (checkin_id);

-- Storage 对象必须经 Storage API 删除；此队列表由硬删除函数填充，后台 worker 完成后标记 processed_at。
create table if not exists campus_photo_purge_queue (
  id            bigserial primary key,
  bucket_id     text not null default 'campus-checkins',
  object_path   text not null,
  queued_at     timestamptz not null default now(),
  request_id    bigint,
  attempts      integer not null default 0,
  processed_at  timestamptz,
  last_error    text,
  unique (bucket_id, object_path)
);

create index if not exists campus_photo_purge_pending_idx
  on campus_photo_purge_queue (queued_at) where processed_at is null;

commit;
