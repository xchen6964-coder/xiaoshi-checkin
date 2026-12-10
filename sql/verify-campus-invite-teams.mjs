// SQL-16 契约测试：教师邀请码一码多团队。仅本地 PGlite。
// 运行：node sql/verify-campus-invite-teams.mjs
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (name) => fs.readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8');
const db = new PGlite();
const results = [];
const pass = (n, d = '') => results.push(`PASS  ${n}${d ? `  ${d}` : ''}`);
const fail = (n, d) => results.push(`FAIL  ${n}  ${d}`);
const check = async (name, fn) => { try { pass(name, (await fn()) || ''); } catch (e) { fail(name, String(e?.message || e).split('\n')[0]); } };
const asOwner = async () => { await db.exec('reset role'); await db.query(`select set_config('request.jwt.claims','',false)`); };
const as = async (uid, role = 'authenticated') => { await db.exec('reset role'); await db.exec(`set role ${role}`); await db.query(`select set_config('request.jwt.claims',$1,false)`, [JSON.stringify({ sub: uid, role })]); };
const rpc = async (sql, params = []) => (await db.query(sql, params)).rows[0]?.value;
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];

await db.exec(`create role anon; create role authenticated;
create schema storage;
create table storage.objects (bucket_id text not null, name text not null, metadata jsonb not null default '{}'::jsonb);
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text unique,
  raw_user_meta_data jsonb not null default '{}'::jsonb, banned_until timestamptz, email_confirmed_at timestamptz);`);
await db.exec(read('./08-campus-schema.sql'));
await db.exec(read('./09-campus-security.sql'));
await db.exec(read('./16-campus-invite-teams.sql'));
pass('08/09/16 可执行');

const ADMIN = '11111111-1111-4111-8111-111111111111';
const T1 = 'a0000000-0000-4000-8000-000000000001';
const T2 = 'b0000000-0000-4000-8000-000000000002';
await asOwner();
await db.exec(`insert into campus_system_admins(auth_uid) values ('${ADMIN}');
insert into campus_profiles(id, auth_uid, display_name, account_type)
values ('10000000-0000-4000-8000-000000000001','${ADMIN}','管理员','team_leader');
insert into campus_teams(id, name, team_code, leader_profile_id)
values ('${T1}','一队','T-1','10000000-0000-4000-8000-000000000001'),
       ('${T2}','二队','T-2','10000000-0000-4000-8000-000000000001');`);

let code;
await check('教师码一次绑两个团队，只生成一个码', async () => {
  await as(ADMIN);
  const r = await rpc(`select public.campus_issue_invite('teacher', 10, null, null, array['${T1}','${T2}']::uuid[]) value`);
  await asOwner();
  if (!r.code) throw new Error(JSON.stringify(r));
  code = r.code;
  const row = await one(`select cardinality(team_ids) n, team_id from campus_invite_codes where code=$1`, [code]);
  if (row.n !== 2 || row.team_id !== T1) throw new Error(JSON.stringify(row));
  return `${code} · ${row.n} 个团队`;
});
await check('学生码不允许带团队', async () => {
  await as(ADMIN);
  let msg = '';
  try { await db.query(`select public.campus_issue_invite('student', 5, null, null, array['${T1}']::uuid[])`); }
  catch (e) { msg = String(e.message || e); }
  await asOwner();
  if (!msg.includes('invite_scope_invalid')) throw new Error('未拒绝：' + msg.slice(0, 60));
  return '→ invite_scope_invalid';
});
await check('教师码不给团队也拒绝', async () => {
  await as(ADMIN);
  let msg = '';
  try { await db.query(`select public.campus_issue_invite('teacher', 5, null, null, null)`); }
  catch (e) { msg = String(e.message || e); }
  await asOwner();
  if (!msg.includes('invite_scope_invalid')) throw new Error('未拒绝：' + msg.slice(0, 60));
  return '→ invite_scope_invalid';
});
await check('匿名可查码对应团队', async () => {
  await as('00000000-0000-4000-8000-000000000000', 'anon');
  const ok = await rpc(`select public.campus_invite_public_info($1) value`, [code]);
  const bad = await rpc(`select public.campus_invite_public_info('NOT-EXIST') value`);
  await asOwner();
  if (!ok.valid || ok.invite_type !== 'teacher' || ok.teams.length !== 2) throw new Error(JSON.stringify(ok));
  if (bad.valid !== false) throw new Error(JSON.stringify(bad));
  return `2 个团队，无效码 valid=false`;
});
await check('教师注册：选列表内团队成功', async () => {
  const UID = '22222222-2222-4222-8222-222222222222';
  await asOwner();
  await db.exec(`insert into auth.users(id, email, email_confirmed_at) values ('${UID}','t1@x.test', now())`);
  await as(UID);
  const r = await rpc(`select public.campus_register_with_invite($1,'王老师','${T2}') value`, [code]);
  await asOwner();
  if (!r.profile_id) throw new Error(JSON.stringify(r));
  const m = await one(`select team_id from campus_team_members where profile_id=$1::uuid`, [r.profile_id]);
  if (m.team_id !== T2) throw new Error('入队 ' + m.team_id);
  return '进入二队';
});
await check('教师注册：选列表外团队被拒', async () => {
  const UID = '33333333-3333-4333-8333-333333333333';
  await asOwner();
  await db.exec(`insert into auth.users(id, email, email_confirmed_at) values ('${UID}','t2@x.test', now())`);
  await as(UID);
  let msg = '';
  try { await db.query(`select public.campus_register_with_invite($1,'李老师','${'c0000000-0000-4000-8000-000000000003'}')`, [code]); }
  catch (e) { msg = String(e.message || e); }
  await asOwner();
  if (!msg.includes('team_not_in_invite')) throw new Error('未拒绝：' + msg.slice(0, 60));
  return '→ team_not_in_invite';
});
await check('老单团队码仍可用（team_ids 回退 team_id）', async () => {
  await asOwner();
  await db.exec(`insert into campus_invite_codes(code, invite_type, team_id, team_ids, max_uses, created_by)
                 values ('LEGACY-1','teacher','${T1}','{}'::uuid[],5,'${ADMIN}')`);
  await as('00000000-0000-4000-8000-000000000000', 'anon');
  const info = await rpc(`select public.campus_invite_public_info('LEGACY-1') value`);
  await asOwner();
  if (!info.valid || info.teams.length !== 1) throw new Error(JSON.stringify(info));
  return '1 个团队';
});

const failed = results.filter((r) => r.startsWith('FAIL'));
console.log(results.join('\n'));
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exitCode = failed.length ? 1 : 0;
