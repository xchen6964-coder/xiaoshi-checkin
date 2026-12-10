// SQL-17 契约测试：批量建的教师当天即可用（周期提前到今天）。仅本地 PGlite。
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const read = (n) => fs.readFileSync(fileURLToPath(new URL(n, import.meta.url)), 'utf8');
const db = new PGlite({ extensions: { pgcrypto } });
const results = [];
const pass = (n, d = '') => results.push(`PASS  ${n}${d ? `  ${d}` : ''}`);
const fail = (n, d) => results.push(`FAIL  ${n}  ${d}`);
const check = async (name, fn) => { try { pass(name, (await fn()) || ''); } catch (e) { fail(name, String(e?.message || e).split('\n')[0]); } };
const asOwner = async () => { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claims','',false)`); };
const as = async (uid, role = 'authenticated') => { await db.exec('reset role'); await db.exec(`set role ${role}`); await db.query(`select set_config('request.jwt.claims',$1,false)`, [JSON.stringify({ sub: uid, role })]); };
const rpc = async (sql, p = []) => (await db.query(sql, p)).rows[0]?.value;
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];

await db.exec(`create role anon; create role authenticated;
create schema storage;
create table storage.objects (bucket_id text not null, name text not null, metadata jsonb not null default '{}'::jsonb);
create schema auth;
create table auth.users (instance_id uuid, id uuid primary key default gen_random_uuid(), aud varchar(255), role varchar(255),
  email varchar(255) unique, encrypted_password varchar(255), email_confirmed_at timestamptz,
  confirmation_token varchar(255), recovery_token varchar(255), email_change varchar(255),
  email_change_token_new varchar(255), email_change_token_current varchar(255), phone_change text,
  phone_change_token varchar(255), reauthentication_token varchar(255), email_change_confirm_status smallint default 0,
  is_super_admin boolean default false, created_at timestamptz default now(), updated_at timestamptz default now(),
  raw_app_meta_data jsonb, raw_user_meta_data jsonb, is_sso_user boolean default false, is_anonymous boolean default false,
  banned_until timestamptz);
create table auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid, identity_data jsonb,
  provider text, provider_id text, last_sign_in_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now());`);
for (const f of ['./08-campus-schema.sql', './09-campus-security.sql', './12-campus-history.sql', './13-campus-admin-teams.sql', './14-campus-accounts.sql', './15-campus-batch-roles.sql', './17-campus-teacher-today.sql']) {
  await db.exec(read(f));
}
pass('08/09/12/13/14/15/17 可执行');

const ADMIN = '11111111-1111-4111-8111-111111111111';
const T = 'a0000000-0000-4000-8000-000000000001';
await asOwner();
await db.exec(`insert into campus_system_admins(auth_uid) values ('${ADMIN}');
insert into campus_profiles(id, auth_uid, display_name, account_type)
values ('10000000-0000-4000-8000-000000000001','${ADMIN}','管理员','team_leader');
insert into campus_teams(id, name, team_code, leader_profile_id)
values ('${T}','一队','T-1','10000000-0000-4000-8000-000000000001');
insert into campus_team_members(team_id, profile_id, role, joined_at) values ('${T}','10000000-0000-4000-8000-000000000001','team_leader', now() - interval '5 days');
update campus_history_settings set baseline_date = public.campus_shanghai_today() - 1;`);

let created;
await check('教师建号：成员周期提前到今天', async () => {
  await as(ADMIN);
  created = await rpc(`select public.campus_admin_create_account('王老师','wangls','123456','teacher','${T}') value`);
  await asOwner();
  if (!created.ok) throw new Error(JSON.stringify(created));
  const p = await one(`select effective_from, effective_to, role, source from campus_membership_periods
    where profile_id=$1::uuid and kind='team'`, [created.profile_id]);
  const today = (await one('select public.campus_shanghai_today() d')).d;
  if (String(p.effective_from) !== String(today)) throw new Error('周期从 ' + p.effective_from + ' 开始，今天 ' + today);
  if (p.effective_to !== null) throw new Error('周期被关闭了');
  return `${p.effective_from} 起，role=${p.role}`;
});
await check('当天角色判断：教师当天就是 teacher', async () => {
  await asOwner();
  const today = (await one('select public.campus_shanghai_today() d')).d;
  const role = await one(`select public.campus_team_role_on($1::uuid,$2::uuid,$3::date) r`, [T, created.profile_id, today]);
  if (role.r !== 'teacher') throw new Error('当天角色 ' + role.r);
  return role.r;
});
await check('当天上下文里能看到团队', async () => {
  const uid = created.auth_uid;
  await as(uid);
  const ctx = await rpc('select public.campus_my_context(null) value');
  await asOwner();
  const teams = (ctx.teams || []).map((t) => t.id);
  if (!teams.includes(T)) throw new Error('上下文团队：' + JSON.stringify(teams));
  return `团队数 ${teams.length}`;
});
await check('负责人仍按次日生效（未被打平）', async () => {
  await as(ADMIN);
  const r = await rpc(`select public.campus_admin_create_account('李负责','lifz','123456','team_leader','${T}') value`);
  await asOwner();
  if (r.error !== 'team_has_leader') throw new Error('应拒绝：' + JSON.stringify(r));
  return r.error;
});

const failed = results.filter((r) => r.startsWith('FAIL'));
console.log(results.join('\n'));
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exitCode = failed.length ? 1 : 0;
