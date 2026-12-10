// 校园版 SQL-13 本地回归：管理员建团队、精确查账号、授权负责人、权限与幂等。
// 运行：node sql/verify-campus-admin.mjs
// PGlite 离线执行 08/09/12/13；不连接 Supabase，不访问真实账号或数据库。
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (name) => fs.readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8');
const db = new PGlite();
const results = [];
const pass = (name, detail = '') => results.push(`PASS  ${name}${detail ? `  ${detail}` : ''}`);
const fail = (name, detail) => results.push(`FAIL  ${name}  ${detail}`);

async function check(name, fn) {
  try {
    const detail = await fn();
    pass(name, detail || '');
  } catch (error) {
    fail(name, String(error?.message || error).split('\n')[0]);
  }
}

async function assertError(name, fn, expected = '') {
  let message = '';
  try {
    await fn();
    throw new Error(name + '：应当拒绝，但操作成功');
  } catch (error) {
    message = String(error?.message || error);
  }
  if (message.includes('应当拒绝，但操作成功')) throw new Error(message);
  if (expected && !message.includes(expected)) throw new Error(`${name}：错误原因不符：${message.split('\n')[0]}`);
  return `→ ${message.split('\n')[0].slice(0, 88)}`;
}

async function setIdentity(uid, role = 'authenticated') {
  await db.exec('reset role');
  await db.exec(`set role ${role}`);
  await db.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: uid, role })]);
}

async function asOwner() {
  await db.exec('reset role');
  await db.query(`select set_config('request.jwt.claims', '', false)`);
}

async function scalar(sql, params = []) {
  const result = await db.query(sql, params);
  return result.rows[0]?.n;
}

async function one(sql, params = []) {
  const result = await db.query(sql, params);
  return result.rows[0];
}

async function rpc(sql, params = []) {
  const result = await db.query(sql, params);
  return result.rows[0]?.value;
}

// 管理员核对 + 确认授权：正式入口要求提交稳定 UID、profile 与确认指纹。
async function lookupAsAdmin(email, teamId = null, teamName = null) {
  await setIdentity(AUTH_ADMIN);
  return rpc(`select public.campus_admin_lookup_account($1,$2,$3) value`, [email, teamId, teamName]);
}
async function grantWithLookup(teamId, email, lookup) {
  return rpc(`select public.campus_admin_authorize_leader($1,$2,$3,$4,$5) value`,
    [teamId, email, lookup.auth_uid, lookup.profile ? lookup.profile.id : null, lookup.fingerprint]);
}
async function createWithLookup(name, email, lookup) {
  return rpc(`select public.campus_admin_create_team($1,$2,$3,$4,$5) value`,
    [name, email, lookup.auth_uid, lookup.profile ? lookup.profile.id : null, lookup.fingerprint]);
}

await db.exec(`create role anon; create role authenticated;
create schema storage;
create table storage.objects (bucket_id text not null, name text not null, metadata jsonb not null default '{}'::jsonb);
create schema auth;
create table auth.users(
  id uuid primary key,
  email text,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  banned_until timestamptz,
  email_confirmed_at timestamptz
);`);
await db.exec(read('./08-campus-schema.sql'));
await db.exec(read('./09-campus-security.sql'));
await db.exec(read('./12-campus-history.sql'));
await db.exec(read('./13-campus-admin-teams.sql'));
pass('08/09/12/13 脚本可执行');

const TEAM_A = 'a0000000-0000-4000-8000-000000000001';
const TEAM_B = 'b0000000-0000-4000-8000-000000000002';
const TEAM_EMPTY = 'e0000000-0000-4000-8000-000000000003';
const TEAM_NEW = 'f0000000-0000-4000-8000-000000000004';
const TEAM_CREATE = 'c0000000-0000-4000-8000-000000000005';
const TEAM_PURE = 'd0000000-0000-4000-8000-000000000006';
const CLASS_A = '70000000-0000-4000-8000-000000000001';
const PROFILE_L1 = '10000000-0000-4000-8000-000000000001';
const PROFILE_L2 = '10000000-0000-4000-8000-000000000002';
const PROFILE_STUDENT = '10000000-0000-4000-8000-000000000003';
const PROFILE_TEACHER = '10000000-0000-4000-8000-000000000004';
const PROFILE_DISABLED = '10000000-0000-4000-8000-000000000005';
const PROFILE_STALE = '10000000-0000-4000-8000-000000000006';
const PROFILE_SELF = '10000000-0000-4000-8000-000000000007';
// 线上 auth.users.id 是 uuid；测试 fixture 也用真实 uuid，避免 text 类型掩盖问题。
const AUTH_ADMIN = '0a000000-0000-4000-8000-000000000001';
const AUTH_L1 = '0a000000-0000-4000-8000-000000000002';
const AUTH_L2 = '0a000000-0000-4000-8000-000000000003';
const AUTH_STUDENT = '0a000000-0000-4000-8000-000000000004';
const AUTH_TEACHER = '0a000000-0000-4000-8000-000000000005';
const AUTH_DISABLED = '0a000000-0000-4000-8000-000000000006';
const AUTH_PURE_CREATE = '0a000000-0000-4000-8000-000000000007';
const AUTH_PURE_GRANT = '0a000000-0000-4000-8000-000000000008';
const AUTH_PURE_SECOND = '0a000000-0000-4000-8000-000000000009';
const AUTH_BANNED = '0a000000-0000-4000-8000-00000000000a';
const AUTH_UNCONFIRMED = '0a000000-0000-4000-8000-00000000000b';
const AUTH_STALE = '0a000000-0000-4000-8000-00000000000c';
const AUTH_SELF = '0a000000-0000-4000-8000-00000000000d';
const AUTH_CONC = '0a000000-0000-4000-8000-00000000000e';
const PLAN = '40000000-0000-4000-8000-000000000001';
const ITEM = '50000000-0000-4000-8000-000000000001';
// 同团队角色转换、关系变化与邮箱换 UID 的独立 fixture。
const TEAM_SAME_S = '5a000000-0000-4000-8000-000000000001';
const TEAM_SAME_T = '5a000000-0000-4000-8000-000000000002';
const TEAM_MOVE = '5a000000-0000-4000-8000-000000000003';
const TEAM_REENTRY = '5a000000-0000-4000-8000-000000000004';
const PROFILE_SAME_S = '5b000000-0000-4000-8000-000000000001';
const PROFILE_SAME_T = '5b000000-0000-4000-8000-000000000002';
const PROFILE_MOVE = '5b000000-0000-4000-8000-000000000003';
const PROFILE_REENTRY = '5b000000-0000-4000-8000-000000000004';
const AUTH_SAME_S = '0a000000-0000-4000-8000-000000000010';
const AUTH_SAME_T = '0a000000-0000-4000-8000-000000000011';
const AUTH_MOVE = '0a000000-0000-4000-8000-000000000012';
const AUTH_REENTRY = '0a000000-0000-4000-8000-000000000015';
const AUTH_SWAP_OLD = '0a000000-0000-4000-8000-000000000013';
const AUTH_SWAP_NEW = '0a000000-0000-4000-8000-000000000014';
const PLAN_SAME = '5c000000-0000-4000-8000-000000000001';
const ITEM_SAME = '5d000000-0000-4000-8000-000000000001';

const TODAY = (await db.query(`select public.campus_shanghai_today()::text d`)).rows[0].d;
const TOMORROW = (await db.query(`select public.campus_period_effective_date()::text d`)).rows[0].d;
const YESTERDAY = (await db.query(`select (public.campus_shanghai_today() - 1)::text d`)).rows[0].d;
// 报表用例需要覆盖“今天”，把基线拉到 10 天前；次日生效日期仍由 greatest(基线, 今天+1) 得到。
await asOwner();
await db.exec(`update campus_history_settings set baseline_date = public.campus_shanghai_today() - 10 where id`);

await asOwner();
await db.exec(`
insert into auth.users(id,email,raw_user_meta_data,email_confirmed_at) values
 ('${AUTH_ADMIN}','admin@example.cn','{"full_name":"系统管理员"}',now()),
 ('${AUTH_L1}','l1@example.cn','{"full_name":"负责人一"}',now()),
 ('${AUTH_L2}','l2@example.cn','{"full_name":"负责人二"}',now()),
 ('${AUTH_STUDENT}','student@example.cn','{"full_name":"学生甲"}',now()),
 ('${AUTH_TEACHER}','teacher@example.cn','{"full_name":"老师甲"}',now()),
 ('${AUTH_DISABLED}','disabled@example.cn','{"full_name":"停用账号"}',now()),
 ('${AUTH_PURE_CREATE}','pure-create@example.cn','{"full_name":"纯账号创建"}',now()),
 ('${AUTH_PURE_GRANT}','pure-grant@example.cn','{"full_name":"纯账号授权"}',now()),
 ('${AUTH_PURE_SECOND}','pure-second@example.cn','{"full_name":"第二负责人"}',now()),
 ('${AUTH_BANNED}','banned@example.cn','{}',now()),
 ('${AUTH_UNCONFIRMED}','unconfirmed@example.cn','{}',null),
 ('${AUTH_STALE}','stale@example.cn','{"full_name":"旧查找账号"}',now()),
 ('${AUTH_SELF}','self@example.cn','{"full_name":"自建负责人"}',now());
update auth.users set banned_until = now() + interval '1 day' where id = '${AUTH_BANNED}';

insert into campus_system_admins(auth_uid) values ('${AUTH_ADMIN}');
insert into campus_profiles(id,auth_uid,display_name,account_type,active) values
 ('${PROFILE_L1}','${AUTH_L1}','负责人一','team_leader',true),
 ('${PROFILE_L2}','${AUTH_L2}','负责人二','team_leader',true),
 ('${PROFILE_STUDENT}','${AUTH_STUDENT}','学生甲','student',true),
 ('${PROFILE_TEACHER}','${AUTH_TEACHER}','老师甲','teacher',true),
 ('${PROFILE_DISABLED}','${AUTH_DISABLED}','停用账号','team_leader',false),
 ('${PROFILE_SELF}','${AUTH_SELF}','自建负责人','team_leader',true);

insert into campus_teams(id,name,team_code,leader_profile_id) values
 ('${TEAM_A}','团队 A','ADMINTEAM01','${PROFILE_L1}'),
 ('${TEAM_B}','团队 B','ADMINTEAM02','${PROFILE_L2}'),
 ('${TEAM_EMPTY}','空团队','ADMINTEAM03',null),
 ('${TEAM_NEW}','新团队','ADMINTEAM04',null);

insert into campus_team_members(team_id,profile_id,role,active,joined_at) values
 ('${TEAM_A}','${PROFILE_L1}','team_leader',true,now() - interval '10 days'),
 ('${TEAM_A}','${PROFILE_TEACHER}','teacher',true,now() - interval '10 days'),
 ('${TEAM_A}','${PROFILE_STUDENT}','student',true,now() - interval '10 days'),
 ('${TEAM_B}','${PROFILE_L2}','team_leader',true,now() - interval '10 days');

insert into campus_classes(id,team_id,name,class_code,created_by) values
 ('${CLASS_A}','${TEAM_A}','甲班','ADMINCLASS1','${PROFILE_TEACHER}');
insert into campus_class_members(class_id,profile_id,active,joined_at) values
 ('${CLASS_A}','${PROFILE_STUDENT}',true,now() - interval '10 days');

insert into campus_task_plans(id,team_id,title,scope,class_id,starts_on,created_by) values
 ('${PLAN}','${TEAM_A}','每日任务','team',null,'${YESTERDAY}','${PROFILE_TEACHER}');
insert into campus_task_items(id,task_plan_id,title,deadline_time,weekdays,position) values
 ('${ITEM}','${PLAN}','阅读','23:59',array[1,2,3,4,5,6,7]::smallint[],0);
insert into campus_checkins(team_id,task_item_id,profile_id,checkin_date,task_title,due_at,state,late_seconds,submitted_at) values
 ('${TEAM_A}','${ITEM}','${PROFILE_STUDENT}','${YESTERDAY}','阅读','${YESTERDAY} 23:59+08','on_time',0,'${YESTERDAY} 20:00+08');
`);
await db.exec(`delete from public.campus_membership_periods where source like 'trigger:%'`);
await db.exec(`
insert into campus_membership_periods(kind,team_id,profile_id,role,effective_from,source) values
 ('team','${TEAM_A}','${PROFILE_L1}','team_leader','${YESTERDAY}','fixture'),
 ('team','${TEAM_A}','${PROFILE_TEACHER}','teacher','${YESTERDAY}','fixture'),
 ('team','${TEAM_A}','${PROFILE_STUDENT}','student','${YESTERDAY}','fixture'),
 ('team','${TEAM_B}','${PROFILE_L2}','team_leader','${YESTERDAY}','fixture');
insert into campus_membership_periods(kind,class_id,profile_id,effective_from,source) values
 ('class','${CLASS_A}','${PROFILE_STUDENT}','${YESTERDAY}','fixture');
`);
pass('测试数据写入');

// ---------- 表结构与查询入口 ----------
await check('SQL-13 后 leader_profile_id 可为空', async () => {
  const row = await one(`select is_nullable from information_schema.columns
    where table_schema='public' and table_name='campus_teams' and column_name='leader_profile_id'`);
  if (!row || row.is_nullable !== 'YES') throw new Error(JSON.stringify(row));
  return 'nullable=YES';
});
await check('身份版本表 RLS 且客户端无直接授权', async () => {
  const grants = await scalar(`select count(*)::int n from information_schema.role_table_grants
    where grantee in ('anon','authenticated') and table_name='campus_profile_identity_periods'`);
  const rls = await scalar(`select count(*)::int n from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relname='campus_profile_identity_periods' and c.relrowsecurity`);
  if (grants !== 0 || rls !== 1) throw new Error(`grants=${grants} rls=${rls}`);
  return '0 授权 / 1 RLS';
});
await check('管理员精确查账号返回资料、身份与成员关系', async () => {
  await setIdentity(AUTH_ADMIN);
  const v = await rpc(`select public.campus_admin_lookup_account($1,$2) value`, ['student@example.cn', TEAM_EMPTY]);
  if (!v.found || v.email !== 'student@example.cn' || v.profile.id !== PROFILE_STUDENT) throw new Error(JSON.stringify(v));
  if (v.current_type !== 'student' || !v.memberships.some((m) => m.team_id === TEAM_A && m.role === 'student')) {
    throw new Error(JSON.stringify({ type: v.current_type, memberships: v.memberships }));
  }
  if (v.eligible !== true || v.effect.mode !== 'next_day') throw new Error(JSON.stringify(v));
  return `${v.profile.display_name} · ${v.effect.effective_on}`;
});
await check('精确邮箱才命中，模糊/不存在邮箱不返回账号', async () => {
  await setIdentity(AUTH_ADMIN);
  const fuzzy = await rpc(`select public.campus_admin_lookup_account($1,null) value`, ['student']);
  const missing = await rpc(`select public.campus_admin_lookup_account($1,null) value`, ['nobody@example.cn']);
  if (fuzzy.found !== false || missing.found !== false) throw new Error(JSON.stringify({ fuzzy, missing }));
  return `fuzzy=${fuzzy.reason} missing=${missing.reason}`;
});
await check('停用 auth 账号与停用 profile 均拒绝', async () => {
  await setIdentity(AUTH_ADMIN);
  const banned = await rpc(`select public.campus_admin_lookup_account($1,null) value`, ['banned@example.cn']);
  const unconfirmed = await rpc(`select public.campus_admin_lookup_account($1,null) value`, ['unconfirmed@example.cn']);
  const disabled = await rpc(`select public.campus_admin_lookup_account($1,null) value`, ['disabled@example.cn']);
  if (banned.eligible !== false || banned.reason !== 'auth_disabled') throw new Error(JSON.stringify(banned));
  if (unconfirmed.eligible !== false || unconfirmed.reason !== 'email_unconfirmed') throw new Error(JSON.stringify(unconfirmed));
  if (disabled.eligible !== false || disabled.reason !== 'account_disabled') throw new Error(JSON.stringify(disabled));
  return 'banned / unconfirmed / disabled 均拒绝';
});
await check('普通账号不能打开 auth.users 列表', async () => {
  await setIdentity(AUTH_STUDENT);
  await assertError('普通账号不能打开 auth.users 列表', () => db.query('select email from auth.users'), 'permission denied');
});
await check('普通学生不能调用管理员查询', async () => {
  await setIdentity(AUTH_STUDENT);
  await assertError('普通学生不能调用管理员查询', () => rpc(`select public.campus_admin_lookup_account($1,null) value`, ['student@example.cn']), 'not_system_admin');
});
await check('anon 不能执行管理员查询函数', async () => {
  await setIdentity(AUTH_STUDENT, 'anon');
  await assertError('anon 不能执行管理员查询函数', () => rpc(`select public.campus_admin_lookup_account($1,null) value`, ['student@example.cn']), 'permission denied');
});

// ---------- 新建团队 ----------
await check('管理员可新建空团队并返回 32 位代号、待指定负责人', async () => {
  await setIdentity(AUTH_ADMIN);
  const v = await rpc(`select public.campus_admin_create_team($1,null) value`, ['新建空团队']);
  if (!v.team_id || v.team_code.length !== 32 || v.leader !== null || !/pending_leader/.test(v.status)) throw new Error(JSON.stringify(v));
  const team = await one(`select leader_profile_id,hidden from campus_teams where id=$1`, [v.team_id]);
  if (team.leader_profile_id !== null || team.hidden) throw new Error(JSON.stringify(team));
  if (!(await scalar(`select public.campus_can_manage_team($1)::int n`, [v.team_id]))) throw new Error('管理员不能管理空团队');
  await asOwner();
  await db.query(`delete from campus_teams where id=$1`, [v.team_id]);
  return v.team_code;
});
await check('非管理员不能新建团队', async () => {
  await setIdentity(AUTH_STUDENT);
  await assertError('非管理员不能新建团队', () => rpc(`select public.campus_admin_create_team($1,null) value`, ['越权团队']), 'not_system_admin');
});
await check('管理员带纯注册账号建团队：即时生效并建立资料', async () => {
  const lookup = await lookupAsAdmin('pure-create@example.cn', null, '纯账号创建团队');
  if (!lookup.eligible || !lookup.fingerprint) throw new Error(JSON.stringify(lookup));
  const v = await createWithLookup('纯账号创建团队', 'pure-create@example.cn', lookup);
  if (v.leader.mode !== 'immediate' || v.leader.created_profile !== true) throw new Error(JSON.stringify(v));
  const team = await one(`select id,leader_profile_id from campus_teams where name='纯账号创建团队'`);
  if (!team || !team.leader_profile_id) throw new Error(JSON.stringify(team));
  const profile = await one(`select id,account_type from campus_profiles where auth_uid=$1`, [AUTH_PURE_CREATE]);
  if (!profile || profile.account_type !== 'team_leader') throw new Error(JSON.stringify(profile));
  await setIdentity(AUTH_PURE_CREATE);
  if (!(await scalar(`select public.campus_has_team_role($1,array['team_leader']::campus_member_role[])::int n`, [team.id]))) {
    throw new Error('纯账号创建后当天不能管理');
  }
  return v.team_code;
});
await check('带负责人邮箱建团队遇到冲突时整个事务回滚', async () => {
  const lookup = await lookupAsAdmin('l2@example.cn', null, '冲突回滚团队');
  if (lookup.eligible !== false || lookup.reason !== 'leader_active_team_exists') throw new Error(JSON.stringify(lookup));
  const before = await scalar(`select count(*)::int n from campus_teams`);
  await assertError('带负责人邮箱建团队遇到冲突时整个事务回滚',
    () => createWithLookup('冲突回滚团队', 'l2@example.cn', lookup),
    'leader_active_team_exists');
  const after = await scalar(`select count(*)::int n from campus_teams`);
  if (before !== after) throw new Error(`before=${before} after=${after}`);
  return `团队数量保持 ${after}`;
});

await check('原负责人自己建团队流程在 SQL-13 后仍可用', async () => {
  await setIdentity(AUTH_SELF);
  const v = await rpc(`select public.campus_create_team($1) value`, ['自建团队']);
  if (!v.team_id || v.team_code.length !== 32) throw new Error(JSON.stringify(v));
  if (!(await scalar(`select public.campus_can_manage_team($1)::int n`, [v.team_id]))) {
    throw new Error('自建负责人当天不能管理');
  }
  return v.team_code;
});

// ---------- 已有团队授权 ----------
await check('纯注册账号授权到已建空团队：次日生效，今天无管理权', async () => {
  const lookup = await lookupAsAdmin('pure-grant@example.cn', TEAM_EMPTY);
  if (!lookup.eligible || lookup.effect.mode !== 'next_day' || !lookup.fingerprint) throw new Error(JSON.stringify(lookup));
  const v = await grantWithLookup(TEAM_EMPTY, 'pure-grant@example.cn', lookup);
  if (v.mode !== 'next_day' || v.effective_on !== TOMORROW || v.created_profile !== true) throw new Error(JSON.stringify(v));
  const profile = await one(`select id from campus_profiles where auth_uid=$1`, [AUTH_PURE_GRANT]);
  await setIdentity(AUTH_PURE_GRANT);
  if (await scalar(`select public.campus_has_team_role($1,array['team_leader']::campus_member_role[])::int n`, [TEAM_EMPTY])) {
    throw new Error('待生效负责人当天提前获得权限');
  }
  await asOwner();
  const tomorrow = await one(`select public.campus_team_role_on($1,$2,$3)::text role`, [TEAM_EMPTY, profile.id, TOMORROW]);
  if (tomorrow.role !== 'team_leader') throw new Error(JSON.stringify(tomorrow));
  return `profile=${profile.id} effective=${v.effective_on}`;
});
await check('待生效负责人指针不提前出现在我的团队', async () => {
  await setIdentity(AUTH_PURE_GRANT);
  const ctx = await rpc(`select public.campus_my_context($1) value`, [TODAY]);
  if ((ctx.teams || []).some((t) => t.id === TEAM_EMPTY)) throw new Error(JSON.stringify(ctx.teams));
  return '今天不显示待生效团队';
});
await check('陈旧查找结果不能授权：profile 已出现但期望为空', async () => {
  const lookup = await lookupAsAdmin('stale@example.cn', TEAM_EMPTY);
  if (!lookup.eligible || lookup.has_profile !== false) throw new Error(JSON.stringify(lookup));
  await asOwner();
  await db.exec(`insert into campus_profiles(id,auth_uid,display_name,account_type) values
    ('${PROFILE_STALE}','${AUTH_STALE}','旧查找账号','student')`);
  await setIdentity(AUTH_ADMIN);
  await assertError('陈旧查找结果不能授权：profile 已出现但期望为空',
    () => grantWithLookup(TEAM_EMPTY, 'stale@example.cn', lookup),
    'lookup_stale');
});
await check('授权必须带稳定 auth UID 与确认指纹', async () => {
  await setIdentity(AUTH_ADMIN);
  await assertError('授权必须带稳定 auth UID 与确认指纹',
    () => rpc(`select public.campus_admin_authorize_leader($1,$2,$3,$4,$5) value`, [TEAM_EMPTY, 'stale@example.cn', null, null, null]),
    'lookup_required');
});
await check('另一账号负责在用团队时明确阻止，不静默移交', async () => {
  const lookup = await lookupAsAdmin('l2@example.cn', TEAM_EMPTY);
  if (lookup.eligible !== false || lookup.reason !== 'leader_active_team_exists') throw new Error(JSON.stringify(lookup));
  await assertError('另一账号负责在用团队时明确阻止',
    () => grantWithLookup(TEAM_EMPTY, 'l2@example.cn', lookup),
    'leader_active_team_exists');
});
await check('同一团队可累加多个负责人，原负责人权限保留', async () => {
  const lookup = await lookupAsAdmin('pure-second@example.cn', TEAM_A);
  if (!lookup.eligible || lookup.effect.mode !== 'next_day') throw new Error(JSON.stringify(lookup));
  const v = await grantWithLookup(TEAM_A, 'pure-second@example.cn', lookup);
  if (v.mode !== 'next_day') throw new Error(JSON.stringify(v));
  const leaders = await scalar(`select count(*)::int n from campus_team_members
    where team_id=$1 and role='team_leader' and active`, [TEAM_A]);
  if (leaders !== 2) throw new Error('负责人数量=' + leaders);
  const pointer = await one(`select leader_profile_id::text p from campus_teams where id=$1`, [TEAM_A]);
  if (pointer.p !== PROFILE_L1) throw new Error('主负责人指针被覆盖：' + JSON.stringify(pointer));
  await setIdentity(AUTH_L1);
  if (!(await scalar(`select public.campus_has_team_role($1,array['team_leader']::campus_member_role[])::int n`, [TEAM_A]))) {
    throw new Error('原负责人权限被覆盖');
  }
  return '团队 A 两位负责人';
});
await check('同一账号重复授权被拒绝', async () => {
  const lookup = await lookupAsAdmin('pure-second@example.cn', TEAM_A);
  if (lookup.eligible !== false || lookup.reason !== 'already_leader') throw new Error(JSON.stringify(lookup));
  await assertError('同一账号重复授权被拒绝',
    () => grantWithLookup(TEAM_A, 'pure-second@example.cn', lookup),
    'already_leader');
});

// ---------- 学生/老师身份转换 ----------
await check('学生转负责人：今天原任务与原团队、次日新身份', async () => {
  const beforeCheckins = await scalar(`select count(*)::int n from campus_checkins where profile_id=$1`, [PROFILE_STUDENT]);
  const lookup = await lookupAsAdmin('student@example.cn', TEAM_NEW);
  if (!lookup.eligible || lookup.current_type !== 'student' || lookup.effect.mode !== 'next_day') throw new Error(JSON.stringify(lookup));
  const v = await grantWithLookup(TEAM_NEW, 'student@example.cn', lookup);
  if (v.closed_team_relations !== 1 || v.closed_class_relations !== 1) throw new Error(JSON.stringify(v));

  await asOwner();
  if (!(await scalar(`select public.campus_profile_assigned_on($1,$2,$3)::int n`, [PLAN, PROFILE_STUDENT, TODAY]))) {
    throw new Error('今天原任务分配丢失');
  }
  const oldToday = await one(`select public.campus_team_role_on($1,$2,$3)::text role`, [TEAM_A, PROFILE_STUDENT, TODAY]);
  const oldTomorrow = await one(`select public.campus_team_role_on($1,$2,$3)::text role`, [TEAM_A, PROFILE_STUDENT, TOMORROW]);
  const newTomorrow = await one(`select public.campus_team_role_on($1,$2,$3)::text role`, [TEAM_NEW, PROFILE_STUDENT, TOMORROW]);
  if (oldToday.role !== 'student' || oldTomorrow.role !== null || newTomorrow.role !== 'team_leader') {
    throw new Error(JSON.stringify({ oldToday, oldTomorrow, newTomorrow }));
  }
  const typeToday = await one(`select public.campus_account_type_on($1,$2)::text t`, [PROFILE_STUDENT, TODAY]);
  const typeTomorrow = await one(`select public.campus_account_type_on($1,$2)::text t`, [PROFILE_STUDENT, TOMORROW]);
  if (typeToday.t !== 'student' || typeTomorrow.t !== 'team_leader') throw new Error(JSON.stringify({ typeToday, typeTomorrow }));
  const afterCheckins = await scalar(`select count(*)::int n from campus_checkins where profile_id=$1`, [PROFILE_STUDENT]);
  if (beforeCheckins !== afterCheckins) throw new Error('历史打卡被改动');
  return '今天学生 / 次日负责人；历史不变';
});
await check('学生转负责人后当天不能另加入团队', async () => {
  await setIdentity(AUTH_STUDENT);
  await assertError('学生转负责人后当天不能另加入团队',
    () => rpc(`select public.campus_join_team($1) value`, ['ADMINTEAM02']),
    'leader_account_transition');
});
await check('转负责人后旧身份入口（搜索/班级/登记）也按当前关系拒绝', async () => {
  await setIdentity(AUTH_STUDENT);
  await assertError('转负责人后不能再用旧身份搜索团队',
    () => db.query(`select * from public.campus_lookup_team_code('ADMINTEAM02')`),
    'leader_account_transition');
  await assertError('转负责人后不能再用旧身份搜索班级',
    () => db.query(`select * from public.campus_lookup_class_code('ADMINCLASS1')`),
    'leader_account_transition');
  await assertError('转负责人后不能再用旧身份加入班级',
    () => rpc(`select public.campus_join_class($1) value`, ['ADMINCLASS1']),
    'leader_account_transition');
  await setIdentity(AUTH_ADMIN);
  const invite = await rpc(`select public.campus_issue_invite('teacher',1,$1) value`, [TEAM_A]);
  await setIdentity(AUTH_STUDENT);
  await assertError('转负责人后不能再用旧身份登记教师码',
    () => rpc(`select public.campus_register_with_invite($1,$2) value`, [invite.code, '学生甲']),
    'leader_account_transition');
});
await check('非学生身份在照片校验前被打卡入口拒绝', async () => {
  // 只验证角色拒绝路径：老师账号在 student_only 处返回，不进入照片/存储校验。
  await setIdentity(AUTH_TEACHER);
  await assertError('非学生身份在照片校验前被打卡入口拒绝',
    () => rpc(`select public.campus_submit_checkin($1,$2,$3::jsonb) value`, [ITEM, TODAY, '[]']),
    'student_only');
});
await check('老师转负责人：今天旧团队管理保留、次日关闭', async () => {
  await setIdentity(AUTH_TEACHER);
  const beforeManage = await scalar(`select public.campus_can_manage_team($1)::int n`, [TEAM_A]);
  if (!beforeManage) throw new Error('转换前老师不能管理');
  const lookup = await lookupAsAdmin('teacher@example.cn', TEAM_NEW);
  if (!lookup.eligible || lookup.current_type !== 'teacher') throw new Error(JSON.stringify(lookup));
  const v = await grantWithLookup(TEAM_NEW, 'teacher@example.cn', lookup);
  if (v.mode !== 'next_day') throw new Error(JSON.stringify(v));

  await setIdentity(AUTH_TEACHER);
  if (!(await scalar(`select public.campus_can_manage_team($1)::int n`, [TEAM_A]))) throw new Error('当天旧团队管理丢失');
  await asOwner();
  const oldToday = await one(`select public.campus_team_role_on($1,$2,$3)::text role`, [TEAM_A, PROFILE_TEACHER, TODAY]);
  const oldTomorrow = await one(`select public.campus_team_role_on($1,$2,$3)::text role`, [TEAM_A, PROFILE_TEACHER, TOMORROW]);
  const newTomorrow = await one(`select public.campus_team_role_on($1,$2,$3)::text role`, [TEAM_NEW, PROFILE_TEACHER, TOMORROW]);
  if (oldToday.role !== 'teacher' || oldTomorrow.role !== null || newTomorrow.role !== 'team_leader') {
    throw new Error(JSON.stringify({ oldToday, oldTomorrow, newTomorrow }));
  }
  return '今天旧老师范围 / 次日新负责人范围';
});

// ---------- 同团队升级、确认指纹与关系变化 ----------
await asOwner();
await db.exec(`
insert into auth.users(id,email,raw_user_meta_data,email_confirmed_at) values
 ('${AUTH_SAME_S}','same-s@example.cn','{"full_name":"同队学生"}',now()),
 ('${AUTH_SAME_T}','same-t@example.cn','{"full_name":"同队老师"}',now()),
 ('${AUTH_MOVE}','move@example.cn','{"full_name":"关系变化学生"}',now()),
 ('${AUTH_REENTRY}','reentry@example.cn','{"full_name":"重入学生"}',now()),
 ('${AUTH_SWAP_OLD}','swap@example.cn','{"full_name":"换邮箱旧账号"}',now()),
 ('${AUTH_SWAP_NEW}','swap-new@example.cn','{"full_name":"换邮箱新账号"}',now());
insert into campus_profiles(id,auth_uid,display_name,account_type) values
 ('${PROFILE_SAME_S}','${AUTH_SAME_S}','同队学生','student'),
 ('${PROFILE_SAME_T}','${AUTH_SAME_T}','同队老师','teacher'),
 ('${PROFILE_MOVE}','${AUTH_MOVE}','关系变化学生','student'),
 ('${PROFILE_REENTRY}','${AUTH_REENTRY}','重入学生','student');
insert into campus_teams(id,name,team_code) values
 ('${TEAM_SAME_S}','同队学生团队','SAMESTU01'),
 ('${TEAM_SAME_T}','同队老师团队','SAMETEA01'),
 ('${TEAM_MOVE}','关系变化团队','MOVETEAM01'),
 ('${TEAM_REENTRY}','重入团队','REENTRY01');
insert into campus_team_members(team_id,profile_id,role,joined_at) values
 ('${TEAM_SAME_S}','${PROFILE_SAME_S}','student',now()-interval '1 day'),
 ('${TEAM_SAME_T}','${PROFILE_SAME_T}','teacher',now()-interval '1 day'),
 ('${TEAM_REENTRY}','${PROFILE_REENTRY}','student',now()-interval '1 day');
update campus_membership_periods set effective_from = public.campus_shanghai_today() - 5
 where profile_id in ('${PROFILE_SAME_S}','${PROFILE_SAME_T}','${PROFILE_REENTRY}');
insert into campus_task_plans(id,team_id,title,scope,class_id,starts_on,created_by) values
 ('${PLAN_SAME}','${TEAM_SAME_S}','同队任务','team',null,'${YESTERDAY}','${PROFILE_SAME_T}');
insert into campus_task_items(id,task_plan_id,title,deadline_time,weekdays,position) values
 ('${ITEM_SAME}','${PLAN_SAME}','阅读','23:59',array[1,2,3,4,5,6,7]::smallint[],0);
insert into campus_task_plan_versions(team_id,task_plan_id,effective_on,title,scope,class_id,starts_on,items,recipients,source) values
 ('${TEAM_SAME_S}','${PLAN_SAME}','${YESTERDAY}','同队任务','team',null,'${YESTERDAY}',
  jsonb_build_array(jsonb_build_object('id','${ITEM_SAME}','title','阅读','deadline_time','23:59','weekdays',to_jsonb(array[1,2,3,4,5,6,7]::smallint[]),'position',0)),
  array[]::uuid[],'fixture');
`);
pass('同队升级与指纹 fixture 写入');

await check('同一状态重复 lookup 的确认指纹稳定', async () => {
  const a = await lookupAsAdmin('swap-new@example.cn', TEAM_EMPTY);
  const b = await lookupAsAdmin('swap-new@example.cn', TEAM_EMPTY);
  if (!a.fingerprint || a.fingerprint !== b.fingerprint) throw new Error(JSON.stringify({ a, b }));
  return a.fingerprint.slice(0, 10);
});
await check('建队授权绑定核对 UID：邮箱换 UID 后拒绝且整笔回滚', async () => {
  const lookup = await lookupAsAdmin('swap@example.cn', null, '换邮箱新建团队');
  if (!lookup.eligible || !lookup.fingerprint) throw new Error(JSON.stringify(lookup));
  await asOwner();
  await db.query(`update auth.users set email='swap-old@example.cn' where id=$1`, [AUTH_SWAP_OLD]);
  await db.query(`update auth.users set email='swap@example.cn' where id=$1`, [AUTH_SWAP_NEW]);
  const before = await scalar(`select count(*)::int n from campus_teams`);
  await setIdentity(AUTH_ADMIN);
  const detail = await assertError('建队授权绑定核对 UID：邮箱换 UID 后拒绝且整笔回滚',
    () => createWithLookup('换邮箱新建团队', 'swap@example.cn', lookup), 'lookup_stale');
  const after = await scalar(`select count(*)::int n from campus_teams`);
  if (before !== after) throw new Error(`团队数量 ${before}->${after}`);
  return detail;
});
await check('确认后新增团队关系：已有团队授权要求重新核对', async () => {
  const lookup = await lookupAsAdmin('move@example.cn', TEAM_MOVE);
  if (!lookup.eligible || !lookup.fingerprint) throw new Error(JSON.stringify(lookup));
  await asOwner();
  await db.query(`insert into campus_team_members(team_id,profile_id,role) values($1,$2,'student')`, [TEAM_MOVE, PROFILE_MOVE]);
  await setIdentity(AUTH_ADMIN);
  const detail = await assertError('确认后新增团队关系：已有团队授权要求重新核对',
    () => grantWithLookup(TEAM_MOVE, 'move@example.cn', lookup), 'confirm_stale');
  await asOwner();
  const leaders = await scalar(`select count(*)::int n from campus_team_members where team_id=$1 and role='team_leader'`, [TEAM_MOVE]);
  if (leaders !== 0) throw new Error('拒绝后仍写入负责人行=' + leaders);
  return detail;
});
await check('建队带负责人缺确认指纹时拒绝且不建团队', async () => {
  await setIdentity(AUTH_ADMIN);
  const before = await scalar(`select count(*)::int n from campus_teams`);
  await assertError('建队带负责人缺确认指纹时拒绝且不建团队',
    () => rpc(`select public.campus_admin_create_team($1,$2) value`, ['缺确认团队', 'pure-create@example.cn']),
    'lookup_required');
  const after = await scalar(`select count(*)::int n from campus_teams`);
  if (before !== after) throw new Error(`团队数量 ${before}->${after}`);
  return '团队数量不变';
});

await check('同团队学生升负责人：历史/当天不变，次日生效，任务与报表同步', async () => {
  const lookup = await lookupAsAdmin('same-s@example.cn', TEAM_SAME_S);
  if (!lookup.eligible || lookup.current_type !== 'student' || lookup.effect.mode !== 'next_day') {
    throw new Error(JSON.stringify(lookup));
  }
  const v = await grantWithLookup(TEAM_SAME_S, 'same-s@example.cn', lookup);
  if (v.mode !== 'next_day') throw new Error(JSON.stringify(v));

  await setIdentity(AUTH_SAME_S);
  const leaderToday = await scalar(`select public.campus_has_team_role($1,array['team_leader']::campus_member_role[])::int n`, [TEAM_SAME_S]);
  const studentToday = await scalar(`select public.campus_has_team_role($1,array['student']::campus_member_role[])::int n`, [TEAM_SAME_S]);
  const manageToday = await scalar(`select public.campus_can_manage_team($1)::int n`, [TEAM_SAME_S]);
  const readToday = await scalar(`select public.campus_can_read_team($1)::int n`, [TEAM_SAME_S]);
  if (leaderToday || !studentToday || manageToday || !readToday) {
    throw new Error(JSON.stringify({ leaderToday, studentToday, manageToday, readToday }));
  }
  await assertError('同队学生当天不能调用管理 RPC',
    () => rpc(`select public.campus_save_task_plan(null,$1,'越权任务','team',null,$2,array[]::uuid[],'[{"title":"x","deadline_time":"23:59","weekdays":[1]}]'::jsonb) value`,
      [TEAM_SAME_S, TODAY]),
    'team_manager_required');

  await asOwner();
  const day = (d) => one(`select public.campus_team_role_on($1,$2,$3)::text role`, [TEAM_SAME_S, PROFILE_SAME_S, d]);
  const yesterdayRole = (await day(YESTERDAY)).role;
  const todayRole = (await day(TODAY)).role;
  const tomorrowRole = (await day(TOMORROW)).role;
  const typeToday = (await one(`select public.campus_account_type_on($1,$2)::text t`, [PROFILE_SAME_S, TODAY])).t;
  const typeTomorrow = (await one(`select public.campus_account_type_on($1,$2)::text t`, [PROFILE_SAME_S, TOMORROW])).t;
  const periods = await db.query(`select role,effective_from::text f,effective_to::text t
    from public.campus_membership_periods where team_id=$1 and profile_id=$2 order by effective_from`, [TEAM_SAME_S, PROFILE_SAME_S]);
  if (yesterdayRole !== 'student' || todayRole !== 'student' || tomorrowRole !== 'team_leader') {
    throw new Error(JSON.stringify({ yesterdayRole, todayRole, tomorrowRole }));
  }
  if (typeToday !== 'student' || typeTomorrow !== 'team_leader') throw new Error(JSON.stringify({ typeToday, typeTomorrow }));
  if (periods.rows.length !== 2
      || periods.rows[0].role !== 'student' || periods.rows[0].t !== TOMORROW
      || periods.rows[1].role !== 'team_leader' || periods.rows[1].f !== TOMORROW) {
    throw new Error(JSON.stringify(periods.rows));
  }
  const assignedToday = await scalar(`select public.campus_profile_assigned_on($1,$2,$3)::int n`, [PLAN_SAME, PROFILE_SAME_S, TODAY]);
  const assignedTomorrow = await scalar(`select public.campus_profile_assigned_on($1,$2,$3)::int n`, [PLAN_SAME, PROFILE_SAME_S, TOMORROW]);
  const reportToday = await scalar(`select count(*)::int n from public.campus_report_expected_rows($1,$2,$2)`, [TEAM_SAME_S, TODAY]);
  const reportTomorrow = await scalar(`select count(*)::int n from public.campus_report_expected_rows($1,$2,$2)`, [TEAM_SAME_S, TOMORROW]);
  const memberTomorrow = await one(`select role::text r from public.campus_team_members_on($1,$2) where profile_id=$3`, [TEAM_SAME_S, TOMORROW, PROFILE_SAME_S]);
  if (!assignedToday || assignedTomorrow || reportToday < 1 || reportTomorrow !== 0 || memberTomorrow.r !== 'team_leader') {
    throw new Error(JSON.stringify({ assignedToday, assignedTomorrow, reportToday, reportTomorrow, memberTomorrow }));
  }
  return '历史/当天学生，次日负责人；任务与报表按天切换';
});
await check('同团队老师升负责人：当天保留老师管理，次日负责人，旧周期不被改写', async () => {
  const lookup = await lookupAsAdmin('same-t@example.cn', TEAM_SAME_T);
  if (!lookup.eligible || lookup.current_type !== 'teacher' || lookup.effect.mode !== 'next_day') {
    throw new Error(JSON.stringify(lookup));
  }
  const v = await grantWithLookup(TEAM_SAME_T, 'same-t@example.cn', lookup);
  if (v.mode !== 'next_day') throw new Error(JSON.stringify(v));
  await setIdentity(AUTH_SAME_T);
  const leaderToday = await scalar(`select public.campus_has_team_role($1,array['team_leader']::campus_member_role[])::int n`, [TEAM_SAME_T]);
  const teacherToday = await scalar(`select public.campus_has_team_role($1,array['teacher']::campus_member_role[])::int n`, [TEAM_SAME_T]);
  const manageToday = await scalar(`select public.campus_can_manage_team($1)::int n`, [TEAM_SAME_T]);
  if (leaderToday || !teacherToday || !manageToday) throw new Error(JSON.stringify({ leaderToday, teacherToday, manageToday }));
  await asOwner();
  const yesterdayRole = (await one(`select public.campus_team_role_on($1,$2,$3)::text role`, [TEAM_SAME_T, PROFILE_SAME_T, YESTERDAY])).role;
  const todayRole = (await one(`select public.campus_team_role_on($1,$2,$3)::text role`, [TEAM_SAME_T, PROFILE_SAME_T, TODAY])).role;
  const tomorrowRole = (await one(`select public.campus_team_role_on($1,$2,$3)::text role`, [TEAM_SAME_T, PROFILE_SAME_T, TOMORROW])).role;
  const periods = await db.query(`select role,effective_from::text f,effective_to::text t
    from public.campus_membership_periods where team_id=$1 and profile_id=$2 order by effective_from`, [TEAM_SAME_T, PROFILE_SAME_T]);
  if (yesterdayRole !== 'teacher' || todayRole !== 'teacher' || tomorrowRole !== 'team_leader') {
    throw new Error(JSON.stringify({ yesterdayRole, todayRole, tomorrowRole }));
  }
  if (periods.rows.length !== 2
      || periods.rows[0].role !== 'teacher' || periods.rows[0].t !== TOMORROW
      || periods.rows[1].role !== 'team_leader' || periods.rows[1].f !== TOMORROW) {
    throw new Error(JSON.stringify(periods.rows));
  }
  return '当天老师可管理，次日负责人；旧老师周期保留';
});
await check('生效日期变化会改变确认指纹（跨日/基线变化必须重核）', async () => {
  const before = await lookupAsAdmin('same-s@example.cn', TEAM_SAME_S);
  try {
    await asOwner();
    await db.exec(`update campus_history_settings set baseline_date = campus_shanghai_today() + 5 where id`);
    const after = await lookupAsAdmin('same-s@example.cn', TEAM_SAME_S);
    if (!before.fingerprint || before.fingerprint === after.fingerprint) {
      throw new Error(JSON.stringify({ before: before.fingerprint, after: after.fingerprint }));
    }
    return `effective_on ${before.effect.effective_on} -> ${after.effect.effective_on}`;
  } finally {
    await asOwner();
    await db.exec(`update campus_history_settings set baseline_date = campus_shanghai_today() - 10 where id`);
  }
});
await check('同角色退出重入仍复用原周期（不新开重复周期）', async () => {
  await asOwner();
  await db.query(`update public.campus_team_members set active=false where team_id=$1 and profile_id=$2`, [TEAM_REENTRY, PROFILE_REENTRY]);
  await db.query(`update public.campus_team_members set active=true where team_id=$1 and profile_id=$2`, [TEAM_REENTRY, PROFILE_REENTRY]);
  const periods = await db.query(`select role,effective_from::text f,effective_to::text t
    from public.campus_membership_periods where team_id=$1 and profile_id=$2 order by effective_from`, [TEAM_REENTRY, PROFILE_REENTRY]);
  if (periods.rows.length !== 1 || periods.rows[0].role !== 'student' || periods.rows[0].t !== null) {
    throw new Error(JSON.stringify(periods.rows));
  }
  return `effective_from=${periods.rows[0].f}`;
});

// ---------- 边界与并发防护 ----------
await check('隐藏团队不能新授负责人', async () => {
  await setIdentity(AUTH_L2);
  await rpc(`select public.campus_hide_team($1) value`, [TEAM_B]);
  const lookup = await lookupAsAdmin('disabled@example.cn', TEAM_B);
  if (lookup.eligible !== false || lookup.reason !== 'team_hidden') throw new Error(JSON.stringify(lookup));
  await assertError('隐藏团队不能新授负责人',
    () => grantWithLookup(TEAM_B, 'disabled@example.cn', lookup),
    'team_hidden');
});
await check('负责人隐藏原团队后可继续用旧流程自建新团队', async () => {
  await setIdentity(AUTH_L2);
  const v = await rpc(`select public.campus_create_team($1) value`, ['隐藏后自建团队']);
  if (!v.team_id || v.team_code.length !== 32) throw new Error(JSON.stringify(v));
  if (!(await scalar(`select public.campus_can_manage_team($1)::int n`, [v.team_id]))) {
    throw new Error('隐藏后新建团队不能管理');
  }
  await asOwner();
  const open = await scalar(`select count(*)::int n from public.campus_membership_periods p
    join public.campus_profiles pr on pr.id = p.profile_id
    where pr.auth_uid = $1 and p.role = 'team_leader' and p.effective_to is null`, [AUTH_L2]);
  if (open !== 1) throw new Error('L2 开放负责人周期=' + open);
  return v.team_code;
});
await check('一名负责人同时最多负责一个在用团队（含待生效）', async () => {
  await setIdentity(AUTH_ADMIN);
  const lookup = await rpc(`select public.campus_admin_lookup_account($1,$2) value`, ['pure-create@example.cn', TEAM_A]);
  if (lookup.eligible !== false || lookup.reason !== 'leader_active_team_exists') throw new Error(JSON.stringify(lookup));
  return '待生效/当前团队均占用名额';
});
await check('非管理员不能授权负责人', async () => {
  await setIdentity(AUTH_TEACHER);
  await assertError('非管理员不能授权负责人',
    () => rpc(`select public.campus_admin_authorize_leader($1,$2,$3,$4,$5) value`, [TEAM_NEW, 'student@example.cn', 'x', null, 'x']),
    'not_system_admin');
});
await check('客户端不能直接写团队/成员表', async () => {
  await setIdentity(AUTH_ADMIN);
  await assertError('客户端不能直接写团队表', () => db.query(`insert into campus_teams(name,team_code) values ('直写','DIRECT')`), 'permission denied');
  await assertError('客户端不能直接改团队列', () => db.query(`update campus_teams set name='改名' where id=$1`, [TEAM_A]), 'permission denied');
  await assertError('客户端不能直接写成员表', () => db.query(`insert into campus_team_members(team_id,profile_id,role) values ($1,$2,'teacher')`, [TEAM_EMPTY, PROFILE_TEACHER]), 'permission denied');
  return '表级/列级写入仍关闭';
});
await check('管理员列表返回空团队与待生效负责人', async () => {
  await setIdentity(AUTH_ADMIN);
  const list = await rpc(`select public.campus_admin_teams() value`);
  if (!Array.isArray(list)) throw new Error('不是数组');
  const empty = list.find((t) => t.id === TEAM_EMPTY);
  if (!empty || empty.leader_count !== 1 || empty.pending_leader_count !== 1) throw new Error(JSON.stringify(empty));
  const teamA = list.find((t) => t.id === TEAM_A);
  if (!teamA || teamA.leader_count !== 2 || !teamA.leaders.some((l) => l.pending === true)) throw new Error(JSON.stringify(teamA));
  return `teams=${list.length} pending=${empty.pending_leader_count}`;
});
await check('邀请码后端范围规则未被放宽', async () => {
  await setIdentity(AUTH_ADMIN);
  await assertError('教师码无团队仍报 invite_scope_invalid',
    () => rpc(`select public.campus_issue_invite('teacher',1,null) value`), 'invite_scope_invalid');
  await assertError('学生码带团队仍报 invite_scope_invalid',
    () => rpc(`select public.campus_issue_invite('student',1,$1) value`, [TEAM_A]), 'invite_scope_invalid');
  const ok = await rpc(`select public.campus_issue_invite('student',1,null) value`);
  if (!ok || !ok.code) throw new Error(JSON.stringify(ok));
  return 'teacher 必须选团队；student/leader 不传团队';
});
await check('新函数 ACL：anon 拒绝、authenticated 允许、PUBLIC 无 EXECUTE', async () => {
  const sigs = [
    'public.campus_admin_lookup_account(text,uuid,text)',
    'public.campus_admin_teams()',
    'public.campus_admin_create_team(text,text,text,uuid,text)',
    'public.campus_admin_authorize_leader(uuid,text,text,uuid,text)'
  ];
  for (const sig of sigs) {
    const anon = await scalar(`select has_function_privilege('anon',$1,'execute')::int n`, [sig]);
    const auth = await scalar(`select has_function_privilege('authenticated',$1,'execute')::int n`, [sig]);
    if (anon !== 0 || auth !== 1) throw new Error(sig + ' anon=' + anon + ' auth=' + auth);
  }
  const publicGrants = await scalar(`select count(*)::int n
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    cross join lateral aclexplode(coalesce(p.proacl, acldefault('f',p.proowner))) a
    where n.nspname='public' and p.proname in (
      'campus_admin_lookup_account','campus_admin_teams','campus_admin_create_team','campus_admin_authorize_leader')
      and a.grantee=0 and a.privilege_type='EXECUTE'`);
  if (publicGrants !== 0) throw new Error('PUBLIC EXECUTE=' + publicGrants);
  return '4 个入口权限正确';
});
await check('内部身份/查找/预览/授权助手不对客户端开放', async () => {
  const sigs = [
    'public.campus_account_type_on(uuid,date)',
    'public.campus_admin_find_auth(text)',
    'public.campus_admin_preview(text,uuid,text,text,boolean,text)',
    'public.campus_admin_apply_leader(uuid,text,text,uuid,text,text,text)'
  ];
  for (const sig of sigs) {
    const anon = await scalar(`select has_function_privilege('anon',$1,'execute')::int n`, [sig]);
    const auth = await scalar(`select has_function_privilege('authenticated',$1,'execute')::int n`, [sig]);
    if (anon !== 0 || auth !== 0) throw new Error(sig + ' anon=' + anon + ' auth=' + auth);
  }
  return '4 个内部助手均不可直接执行';
});

await check('同一账号顺序授权两个团队：只允许一个成功', async () => {
  await asOwner();
  await db.exec(`
insert into auth.users(id,email,raw_user_meta_data,email_confirmed_at)
values ('${AUTH_CONC}','conc@example.cn','{"full_name":"并发账号"}',now());
insert into campus_teams(id,name,team_code,leader_profile_id) values
 ('aa000000-0000-4000-8000-00000000000a','并发一队','CONCTEAM01',null),
 ('bb000000-0000-4000-8000-00000000000b','并发二队','CONCTEAM02',null);
`);
  const first = await lookupAsAdmin('conc@example.cn', 'aa000000-0000-4000-8000-00000000000a');
  const second = await lookupAsAdmin('conc@example.cn', 'bb000000-0000-4000-8000-00000000000b');
  if (!first.eligible || !second.eligible) throw new Error(JSON.stringify({ first, second }));
  // PGlite 是单连接串行执行；这里验证锁/唯一索引下的顺序一致性，不冒充多连接真实压测。
  const a = await grantWithLookup('aa000000-0000-4000-8000-00000000000a', 'conc@example.cn', first);
  const b = await assertError('第二团队被拒绝',
    () => grantWithLookup('bb000000-0000-4000-8000-00000000000b', 'conc@example.cn', second),
    '');
  if (a.status !== 'granted') throw new Error(JSON.stringify(a));
  await asOwner();
  const open = await scalar(`select count(*)::int n from campus_membership_periods p
    join campus_profiles pr on pr.id=p.profile_id
    where pr.auth_uid='${AUTH_CONC}' and p.role='team_leader' and p.effective_to is null`);
  if (open !== 1) throw new Error('open leader periods=' + open);
  return '先成功后拒绝，开放负责人周期=1；' + b;
});

// ---------- 重复迁移与原子性 ----------
await asOwner();
const before = {
  baseline: (await one(`select baseline_date::text d from campus_history_settings where id`)).d,
  versions: await scalar(`select count(*)::int n from campus_task_plan_versions`),
  periods: await scalar(`select count(*)::int n from campus_membership_periods`),
  identities: await scalar(`select count(*)::int n from campus_profile_identity_periods`),
  teams: await scalar(`select count(*)::int n from campus_teams`),
  checkins: await scalar(`select count(*)::int n from campus_checkins`)
};
await db.exec(read('./13-campus-admin-teams.sql'));
const after = {
  baseline: (await one(`select baseline_date::text d from campus_history_settings where id`)).d,
  versions: await scalar(`select count(*)::int n from campus_task_plan_versions`),
  periods: await scalar(`select count(*)::int n from campus_membership_periods`),
  identities: await scalar(`select count(*)::int n from campus_profile_identity_periods`),
  teams: await scalar(`select count(*)::int n from campus_teams`),
  checkins: await scalar(`select count(*)::int n from campus_checkins`)
};
await check('SQL-13 重跑幂等且不重置基线/历史/团队', async () => {
  const same = Object.keys(before).every((k) => String(before[k]) === String(after[k]));
  if (!same) throw new Error(JSON.stringify({ before, after }));
  return `baseline=${after.baseline} versions=${after.versions} periods=${after.periods} identities=${after.identities}`;
});
await check('授权失败不改动任何行（事务原子性）', async () => {
  const beforeTeams = await scalar(`select count(*)::int n from campus_teams`);
  const beforeIdentity = await scalar(`select count(*)::int n from campus_profile_identity_periods`);
  await setIdentity(AUTH_ADMIN);
  await assertError('授权失败不改动任何行',
    () => rpc(`select public.campus_admin_authorize_leader($1,$2,$3,$4,$5) value`, [TEAM_NEW, 'nobody@example.cn', 'x', null, 'x']),
    'account_not_found');
  await asOwner();
  const afterTeams = await scalar(`select count(*)::int n from campus_teams`);
  const afterIdentity = await scalar(`select count(*)::int n from campus_profile_identity_periods`);
  if (beforeTeams !== afterTeams || beforeIdentity !== afterIdentity) {
    throw new Error(JSON.stringify({ beforeTeams, afterTeams, beforeIdentity, afterIdentity }));
  }
  return '失败前后数量一致';
});

await asOwner();
const fails = results.filter((x) => x.startsWith('FAIL')).length;
for (const line of results) console.log(line);
console.log(`TOTAL pass=${results.length - fails} fail=${fails}`);
await db.close();
if (fails) process.exitCode = 1;
