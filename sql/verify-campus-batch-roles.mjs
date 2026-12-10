// SQL-15 契约测试：批量建号支持教师/负责人 + 团队总览。仅本地 PGlite。
// 运行：node sql/verify-campus-batch-roles.mjs
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (name) => fs.readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8');
const db = new PGlite({ extensions: { pgcrypto } });
const results = [];
const pass = (n, d = '') => results.push(`PASS  ${n}${d ? `  ${d}` : ''}`);
const fail = (n, d) => results.push(`FAIL  ${n}  ${d}`);
const check = async (name, fn) => { try { pass(name, (await fn()) || ''); } catch (e) { fail(name, String(e?.message || e).split('\n')[0]); } };
const asOwner = async () => { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claims', '', false)`); };
const as = async (uid, role = 'authenticated') => {
  await db.exec('reset role'); await db.exec(`set role ${role}`);
  await db.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: uid, role })]);
};
const rpc = async (sql, params = []) => (await db.query(sql, params)).rows[0]?.value;
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];

await db.exec(`create role anon; create role authenticated;
create schema storage;
create table storage.objects (bucket_id text not null, name text not null, metadata jsonb not null default '{}'::jsonb);
create schema auth;
create table auth.users (
  instance_id uuid,
  id uuid primary key default gen_random_uuid(),
  aud varchar(255), role varchar(255),
  email varchar(255) unique,
  encrypted_password varchar(255),
  email_confirmed_at timestamptz,
  confirmation_token varchar(255), recovery_token varchar(255),
  email_change varchar(255), email_change_token_new varchar(255), email_change_token_current varchar(255),
  phone_change text, phone_change_token varchar(255), reauthentication_token varchar(255),
  email_change_confirm_status smallint default 0,
  is_super_admin boolean default false,
  created_at timestamptz default now(), updated_at timestamptz default now(),
  raw_app_meta_data jsonb, raw_user_meta_data jsonb,
  is_sso_user boolean default false, is_anonymous boolean default false,
  banned_until timestamptz
);
create table auth.identities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  identity_data jsonb, provider text, provider_id text,
  last_sign_in_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now()
);`);
for (const f of ['./08-campus-schema.sql', './09-campus-security.sql', './12-campus-history.sql', './13-campus-admin-teams.sql', './14-campus-accounts.sql', './15-campus-batch-roles.sql']) {
  await db.exec(read(f));
}
pass('08/09/12/13/14/15 可执行');

const ADMIN = '11111111-1111-4111-8111-111111111111';
const LEADER_OLD = '22222222-2222-4222-8222-222222222222';
const TEAM_A = 'a0000000-0000-4000-8000-000000000001';
const TEAM_EMPTY = 'e0000000-0000-4000-8000-000000000002';

await asOwner();
await db.exec(`insert into campus_system_admins(auth_uid) values ('${ADMIN}');
insert into campus_profiles(id, auth_uid, display_name, account_type)
values ('10000000-0000-4000-8000-000000000001', '${LEADER_OLD}', '老负责人', 'team_leader');
insert into campus_teams(id, name, team_code, leader_profile_id)
values ('${TEAM_A}', '有负责人队', 'T-A', '10000000-0000-4000-8000-000000000001'),
       ('${TEAM_EMPTY}', '空队', 'T-B', null);
insert into campus_team_members(team_id, profile_id, role, joined_at)
values ('${TEAM_A}', '10000000-0000-4000-8000-000000000001', 'team_leader', now() - interval '10 days');`);

await check('团队总览：返回全部团队与人数', async () => {
  await as(ADMIN);
  const list = await rpc(`select public.campus_admin_team_overview() value`);
  await asOwner();
  if (!Array.isArray(list) || list.length !== 2) throw new Error('团队数 ' + JSON.stringify(list));
  const a = list.find((t) => t.team_code === 'T-A');
  if (a.leader_count !== 1 || a.student_count !== 0 || a.teacher_count !== 0) throw new Error(JSON.stringify(a));
  return `${list.length} 个团队，T-A 负责人 ${a.leader_count}`;
});

await check('教师建号必须指定团队', async () => {
  await as(ADMIN);
  const r = await rpc(`select public.campus_admin_create_account('王老师','wangls','123456','teacher', null) value`);
  await asOwner();
  if (r.error !== 'team_required') throw new Error(JSON.stringify(r));
  return r.error;
});

let teacher;
await check('教师建号：入队 teacher 且立即生效', async () => {
  await as(ADMIN);
  teacher = await rpc(`select public.campus_admin_create_account('王老师','wangls','123456','teacher','${TEAM_A}') value`);
  await asOwner();
  if (!teacher.ok) throw new Error(JSON.stringify(teacher));
  const m = await one(`select m.role, m.active, (m.joined_at at time zone 'Asia/Shanghai')::date <= public.campus_shanghai_today() current
    from campus_team_members m join campus_profiles p on p.id=m.profile_id
    where p.login_name='wangls'`);
  if (m.role !== 'teacher' || m.active !== true || m.current !== true) throw new Error(JSON.stringify(m));
  const p = await one(`select account_type from campus_profiles where login_name='wangls'`);
  if (p.account_type !== 'teacher') throw new Error('profile 类型 ' + p.account_type);
  return 'teacher / 立即生效';
});

await check('负责人建号：有负责人的团队拒绝', async () => {
  await as(ADMIN);
  const r = await rpc(`select public.campus_admin_create_account('新负责人','newleader','123456','team_leader','${TEAM_A}') value`);
  await asOwner();
  if (r.error !== 'team_has_leader') throw new Error(JSON.stringify(r));
  return r.error;
});

let leader;
await check('负责人建号：空队成功且次日生效', async () => {
  await as(ADMIN);
  leader = await rpc(`select public.campus_admin_create_account('李负责','lifz','123456','team_leader','${TEAM_EMPTY}') value`);
  await asOwner();
  if (!leader.ok) throw new Error(JSON.stringify(leader));
  const m = await one(`select m.role, (m.joined_at at time zone 'Asia/Shanghai')::date effective
    from campus_team_members m join campus_profiles p on p.id=m.profile_id where p.login_name='lifz'`);
  const t = await one(`select leader_profile_id from campus_teams where id='${TEAM_EMPTY}'`);
  if (m.role !== 'team_leader') throw new Error('角色 ' + m.role);
  if (m.effective <= (await one('select public.campus_shanghai_today() d')).d) throw new Error('生效日不是次日：' + m.effective);
  if (t.leader_profile_id !== leader.profile_id) throw new Error('团队指针没更新');
  return `${m.effective} 生效，指针已写`;
});

await check('学生建号不绑团队', async () => {
  await as(ADMIN);
  const r = await rpc(`select public.campus_admin_create_account('张同学','zhangtx','123456','student', null) value`);
  await asOwner();
  if (!r.ok || r.team_id !== null) throw new Error(JSON.stringify(r));
  const n = await one(`select count(*)::int n from campus_team_members m join campus_profiles p on p.id=m.profile_id where p.login_name='zhangtx'`);
  if (n.n !== 0) throw new Error('学生竟有成员行');
  return '无成员行';
});

await check('非管理员不能建号', async () => {
  await as(LEADER_OLD);
  let msg = '';
  try { await db.query(`select public.campus_admin_create_account('偷建','steal1','123456','student', null)`); }
  catch (e) { msg = String(e.message || e); }
  await asOwner();
  if (!msg.includes('admin_only')) throw new Error('未拒绝：' + msg.slice(0, 60));
  return '→ admin_only';
});

await check('未知角色被拒', async () => {
  await as(ADMIN);
  const r = await rpc(`select public.campus_admin_create_account('怪角色','weird1','123456','owner', null) value`);
  await asOwner();
  if (r.error !== 'role_invalid') throw new Error(JSON.stringify(r));
  return r.error;
});

const failed = results.filter((r) => r.startsWith('FAIL'));
console.log(results.join('\n'));
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exitCode = failed.length ? 1 : 0;
