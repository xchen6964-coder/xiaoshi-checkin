// SQL-20 契约测试：子打卡可选「不用图片，点一下完成」。仅本地 PGlite。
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
const TODAY = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai'}).format(new Date());
const rpc = async (sql, p = []) => (await db.query(sql, p)).rows[0]?.value;
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];

await db.exec(`create role anon; create role authenticated;
create schema storage;
create table storage.objects (bucket_id text not null, name text not null, metadata jsonb not null default '{}'::jsonb);
create schema auth;
create table auth.users (instance_id uuid, id uuid primary key default gen_random_uuid(),
  aud varchar(255), role varchar(255), email text unique, encrypted_password varchar(255),
  email_confirmed_at timestamptz, confirmation_token varchar(255), recovery_token varchar(255),
  email_change varchar(255), email_change_token_new varchar(255), email_change_token_current varchar(255),
  phone_change text, phone_change_token varchar(255), reauthentication_token varchar(255),
  email_change_confirm_status smallint default 0, is_super_admin boolean default false,
  created_at timestamptz default now(), updated_at timestamptz default now(),
  raw_app_meta_data jsonb, raw_user_meta_data jsonb not null default '{}'::jsonb,
  is_sso_user boolean default false, is_anonymous boolean default false,
  banned_until timestamptz);
create table auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid,
  identity_data jsonb, provider text, provider_id text, last_sign_in_at timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now());`);
for (const f of ['./08-campus-schema.sql','./09-campus-security.sql','./12-campus-history.sql','./13-campus-admin-teams.sql','./14-campus-accounts.sql','./15-campus-batch-roles.sql','./16-campus-invite-teams.sql','./17-campus-teacher-today.sql','./18-campus-short-codes.sql','./19-campus-members-directory.sql','./20-campus-optional-photo.sql']) {
  await db.exec(read(f));
}
pass('08–20 依次可执行');

const LEADER = '11111111-1111-4111-8111-111111111111';
const STUDENT = '22222222-2222-4222-8222-222222222222';
const TEAM = 'a0000000-0000-4000-8000-000000000001';
const LP = '10000000-0000-4000-8000-000000000001';
const SP = '10000000-0000-4000-8000-000000000002';

await asOwner();
await db.exec(`insert into campus_profiles(id, auth_uid, display_name, account_type)
values ('${LP}','${LEADER}','负责人','team_leader'), ('${SP}','${STUDENT}','学生','student');
insert into campus_teams(id, name, team_code, leader_profile_id) values ('${TEAM}','一队','001','${LP}');
insert into campus_team_members(team_id, profile_id, role, joined_at) values
 ('${TEAM}','${LP}','team_leader', now() - interval '3 days'),
 ('${TEAM}','${SP}','student', now() - interval '1 day');
update campus_history_settings set baseline_date = '${TODAY}'::date - 2;
update campus_membership_periods set effective_from = '${TODAY}'::date - 1;`);

let plan, items;
await check('保存任务：两项分别设置是否要图片', async () => {
  await as(LEADER);
  const payload = [
    { title: '交图任务', deadline_time: '23:59', weekdays: [1,2,3,4,5,6,7], requires_photo: true },
    { title: '点一下任务', deadline_time: '23:59', weekdays: [1,2,3,4,5,6,7], requires_photo: false }
  ];
  const r = await rpc(`select public.campus_save_task_plan(null,'${TEAM}','测试计划','team',null,'${TODAY}','{}'::uuid[],$1::jsonb) value`, [JSON.stringify(payload)]);
  await asOwner();
  if (!r.task_plan_id) throw new Error(JSON.stringify(r));
  plan = r.task_plan_id;
  items = await db.query(`select id, title, requires_photo from campus_task_items where task_plan_id=$1::uuid order by position`, [plan]);
  if (items.rows.length !== 2) throw new Error('子项数 ' + items.rows.length);
  if (items.rows[0].requires_photo !== true || items.rows[1].requires_photo !== false) throw new Error(JSON.stringify(items.rows));
  const ver = await one(`select items from campus_task_plan_versions where task_plan_id=$1::uuid order by effective_on desc limit 1`, [plan]);
  const flags = ver.items.map((x) => x.requires_photo);
  if (flags[0] !== true || flags[1] !== false) throw new Error('快照 ' + JSON.stringify(flags));
  return 'DB 与版本快照均为 true/false';
});
await check('不交图项目：空图片提交成功', async () => {
  const noPhoto = items.rows[1].id;
  await as(STUDENT);
  const r = await rpc(`select public.campus_submit_checkin($1::uuid, '${TODAY}', '[]'::jsonb) value`, [noPhoto]).catch((e) => ({ error: String(e.message) }));
  await asOwner();
  if (!r || r.error) throw new Error(JSON.stringify(r));
  const c = await one(`select state from campus_checkins where task_item_id=$1::uuid`, [noPhoto]);
  const photos = await one(`select count(*)::int n from campus_checkin_photos`);
  if (!c || photos.n !== 0) throw new Error('打卡/照片状态不符 ' + JSON.stringify({ c, photos }));
  return `${r.state}，照片 0 张`;
});
await check('要图项目：空图片被拒', async () => {
  const withPhoto = items.rows[0].id;
  await as(STUDENT);
  let msg = '';
  try { await db.query(`select public.campus_submit_checkin($1::uuid, '${TODAY}', '[]'::jsonb)`, [withPhoto]); }
  catch (e) { msg = String(e.message || e); }
  await asOwner();
  if (!msg.includes('photo_required')) throw new Error('未拒绝：' + msg.slice(0, 80));
  return '→ photo_required';
});
await check('要图项目：仍拒绝 4 张', async () => {
  const withPhoto = items.rows[0].id;
  await as(STUDENT);
  let msg = '';
  try { await db.query(`select public.campus_submit_checkin($1::uuid, '${TODAY}', '[{}, {}, {}, {}]'::jsonb)`, [withPhoto]); }
  catch (e) { msg = String(e.message || e); }
  await asOwner();
  if (!msg.includes('photo_count_invalid')) throw new Error('未拒绝：' + msg.slice(0, 80));
  return '→ photo_count_invalid';
});
await check('任务板返回 requires_photo 供前端判断', async () => {
  await as(STUDENT);
  const boardRows = (await db.query(`select public.campus_task_board('${TEAM}'::uuid, '${TODAY}') value`)).rows;
  await asOwner();
  const board = boardRows.map((r) => r.value);
  const planRow = board.find((p) => p.id === plan);
  const flags = (planRow?.items || []).map((i) => i.requires_photo);
  if (!flags.includes(false) || !flags.includes(true)) throw new Error(JSON.stringify({ flags, plans: board.length }));
  return 'true/false 都在';
});

const failed = results.filter((r) => r.startsWith('FAIL'));
console.log(results.join('\n'));
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exitCode = failed.length ? 1 : 0;
