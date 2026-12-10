// 账号改造（SQL-14）契约测试：仅在本地 PGlite 运行，不连接 Supabase。
// 用假的 auth.users / auth.identities 模拟 GoTrue 的表结构，验证：
// 账号映射与查重、管理员建号、邀请码改密、限速与权限边界。
// 运行：node sql/verify-campus-accounts.mjs
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (name) => fs.readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8');
const db = new PGlite({ extensions: { pgcrypto } });
const results = [];
const pass = (n, d = '') => results.push(`PASS  ${n}${d ? `  ${d}` : ''}`);
const fail = (n, d) => results.push(`FAIL  ${n}  ${d}`);
const check = async (name, fn) => { try { const d = await fn(); pass(name, d || ''); } catch (e) { fail(name, String(e?.message || e).split('\n')[0]); } };
const expectError = async (name, fn, expected = '') => {
  try { await fn(); fail(name, '应当拒绝，但操作成功'); }
  catch (e) { const m = String(e?.message || e); expected && !m.includes(expected) ? fail(name, `错误原因不符：${m.split('\n')[0]}`) : pass(name, `→ ${m.split('\n')[0].slice(0, 60)}`); }
};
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
  is_sso_user boolean default false, is_anonymous boolean default false
);
create table auth.identities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  identity_data jsonb, provider text, provider_id text,
  last_sign_in_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now(),
  unique (provider_id, provider)
);`);
await db.exec(read('./08-campus-schema.sql'));
await db.exec(read('./09-campus-security.sql'));
await db.exec(read('./14-campus-accounts.sql'));
pass('SQL-14 可在 PGlite 上执行（含 pgcrypto 与假 auth 表）');

const ADMIN = '11111111-1111-4111-8111-111111111111';
const STU1 = '22222222-2222-4222-8222-222222222222';
const TEACHER = '33333333-3333-4333-8333-333333333333';

await asOwner();
await db.exec(`insert into campus_system_admins(auth_uid) values ('${ADMIN}');
insert into campus_profiles(auth_uid, display_name, account_type, login_name)
values ('${ADMIN}', '管理员', 'student', 'boss'),
       ('${STU1}', '老学生', 'student', 'laoxuesheng'),
       ('${TEACHER}', '老师', 'teacher', 'teacher1');
insert into campus_invite_codes(code, invite_type, max_uses, created_by)
values ('XS-GOOD', 'student', 10, '${ADMIN}'),
       ('XS-DEAD', 'student', 10, '${ADMIN}');
update campus_invite_codes set revoked_at = now() where code = 'XS-DEAD';`);

await check('账号转内部邮箱（普通账号加域）', async () => {
  const r = await one(`select public.campus_login_email('ZhangSan') e, public.campus_login_email('2184416950@qq.com') m`);
  if (r.e !== 'zhangsan@students.xiaoshi.local') throw new Error('得到 ' + r.e);
  if (r.m !== '2184416950@qq.com') throw new Error('邮箱被改写 ' + r.m);
  return r.e;
});
await check('账号格式校验', async () => {
  const r = await one(`select public.campus_login_valid('ab') a, public.campus_login_valid('zhang_san') b,
    public.campus_login_valid('张三') c, public.campus_login_valid('zhangsan') d`);
  if (r.a || !r.b || r.c || !r.d) throw new Error(JSON.stringify(r));
  return 'ab/张三 拒绝，zhang_san/zhangsan 通过';
});
await check('匿名可查重：空闲 / 格式错 / 已占用', async () => {
  await as('00000000-0000-4000-8000-000000000000', 'anon');
  const free = await rpc(`select public.campus_login_available('lisi') value`);
  const bad = await rpc(`select public.campus_login_available('ab') value`);
  const taken = await rpc(`select public.campus_login_available('laoxuesheng') value`);
  await asOwner();
  if (free.available !== true) throw new Error('lisi 不可用');
  if (bad.reason !== 'format') throw new Error('ab 未判格式');
  if (taken.reason !== 'taken') throw new Error('laoxuesheng 未判占用');
  return 'lisi=true, ab=format, laoxuesheng=taken';
});
await expectError('非管理员不能建号', async () => {
  await as(STU1);
  await db.query(`select public.campus_admin_create_student('李四','lisi','123456')`);
}, 'admin_only');

let created;
await check('管理员建号：写 auth.users + identities + profile', async () => {
  await as(ADMIN);
  created = await rpc(`select public.campus_admin_create_student('李四','lisi','123456') value`);
  await asOwner();
  if (!created || created.ok !== true) throw new Error(JSON.stringify(created));
  const u = await one(`select email, encrypted_password, email_confirmed_at, raw_user_meta_data from auth.users where lower(email)='lisi@students.xiaoshi.local'`);
  if (!u) throw new Error('auth.users 未写入');
  if (!u.encrypted_password?.startsWith('$2')) throw new Error('口令不是 bcrypt: ' + u.encrypted_password?.slice(0, 8));
  if (!u.email_confirmed_at) throw new Error('未标记邮箱已确认');
  const ok = await one(`select crypt('123456', $1) = $1 valid`, [u.encrypted_password]);
  if (!ok.valid) throw new Error('bcrypt 校验不通过');
  const ids = await one(`select count(*)::int n from auth.identities where user_id = $1::uuid`, [created.auth_uid]);
  if (ids.n !== 1) throw new Error('identities 行数 ' + ids.n);
  const p = await one(`select login_name, account_type, must_change_password from campus_profiles where id = $1::uuid`, [created.profile_id]);
  if (p.login_name !== 'lisi' || p.account_type !== 'student' || p.must_change_password !== true) throw new Error(JSON.stringify(p));
  const tok = await one(`select confirmation_token, recovery_token, email_change, email_change_token_new,
    email_change_token_current, phone_change, phone_change_token, reauthentication_token,
    email_change_confirm_status, is_super_admin
    from auth.users where lower(email)='lisi@students.xiaoshi.local'`);
  const bad = Object.entries(tok).filter(([k, v]) => v === null);
  if (bad.length) throw new Error('GoTrue 令牌列仍为 NULL: ' + bad.map(([k]) => k).join(','));
  if (Number(tok.email_change_confirm_status) !== 0 || tok.is_super_admin !== false) throw new Error('布尔/状态列不对');
  return 'lisi / bcrypt / identity / profile / 令牌列全空串';
});
await check('重复账号被拒', async () => {
  await as(ADMIN);
  const r = await rpc(`select public.campus_admin_create_student('李四二','lisi','123456') value`);
  await asOwner();
  if (r.error !== 'login_taken') throw new Error(JSON.stringify(r));
  return r.error;
});

await check('邀请码改密成功（撤销标记并更新口令）', async () => {
  await asOwner();
  const before = await one(`select encrypted_password from auth.users where lower(email)='lisi@students.xiaoshi.local'`);
  await as('00000000-0000-4000-8000-000000000000', 'anon');
  const r = await rpc(`select public.campus_reset_password_with_invite('lisi','xs-good','newpass123') value`);
  await asOwner();
  if (r.error) throw new Error(JSON.stringify(r));
  const after = await one(`select encrypted_password, must_change_password from auth.users u join campus_profiles p on p.auth_uid = u.id::text where lower(u.email)='lisi@students.xiaoshi.local'`);
  if (before.encrypted_password === after.encrypted_password) throw new Error('口令没变');
  const ok = await one(`select crypt('newpass123', $1) = $1 valid`, [after.encrypted_password]);
  if (!ok.valid) throw new Error('新口令校验失败');
  if (after.must_change_password) throw new Error('must_change_password 未清');
  return '口令已更新，标记已清';
});
await check('教师账号不能用学生码改密', async () => {
  await as('00000000-0000-4000-8000-000000000000', 'anon');
  const r = await rpc(`select public.campus_reset_password_with_invite('teacher1','XS-GOOD','whatever123') value`);
  await asOwner();
  if (r.error !== 'invalid') throw new Error(JSON.stringify(r));
  return r.error;
});
await check('已撤销的邀请码改不了密码', async () => {
  await as('00000000-0000-4000-8000-000000000000', 'anon');
  const r = await rpc(`select public.campus_reset_password_with_invite('lisi','XS-DEAD','whatever123') value`);
  await asOwner();
  if (r.error !== 'invalid') throw new Error(JSON.stringify(r));
  return r.error;
});
await check('连续 5 次失败后锁 15 分钟', async () => {
  await as('00000000-0000-4000-8000-000000000000', 'anon');
  let last;
  for (let i = 0; i < 5; i++) last = await rpc(`select public.campus_reset_password_with_invite('laoxuesheng','XS-NOPE','whatever123') value`);
  const locked = await rpc(`select public.campus_reset_password_with_invite('laoxuesheng','XS-GOOD','whatever123') value`);
  await asOwner();
  if (last.error !== 'invalid') throw new Error('第 5 次：' + JSON.stringify(last));
  if (locked.error !== 'rate_limited') throw new Error('未锁定：' + JSON.stringify(locked));
  return '5 次后 rate_limited';
});
await check('改密后清初始密码标记（本人调用）', async () => {
  await asOwner();
  await db.exec(`update campus_profiles set must_change_password = true where lower(login_name) = 'laoxuesheng'`);
  await as(STU1);
  const r = await rpc(`select public.campus_clear_must_change() value`);
  await asOwner();
  const p = await one(`select must_change_password from campus_profiles where lower(login_name)='laoxuesheng'`);
  if (r.cleared !== 1 || p.must_change_password !== false) throw new Error(JSON.stringify({ r, p }));
  return 'cleared=1';
});
await check('匿名不能调建号与清标记', async () => {
  await as('00000000-0000-4000-8000-000000000000', 'anon');
  const a = await rpc(`select public.campus_admin_create_student('王五','wangwu','123456') value`).catch((e) => ({ error: e.message }));
  const b = await rpc(`select public.campus_clear_must_change() value`).catch((e) => ({ error: e.message }));
  await asOwner();
  if (!a?.error && a?.ok) throw new Error('匿名竟然建号成功');
  if (!b?.error && b?.cleared !== undefined) throw new Error('匿名竟然清了标记');
  return '两处都被拒';
});

await check('自助注册补写账号名（只能写一次）', async () => {
  await asOwner();
  const NEW = '44444444-4444-4444-8444-444444444444';
  await db.exec(`insert into campus_profiles(auth_uid, display_name, account_type) values ('${NEW}', '新学生', 'student')`);
  await as(NEW);
  const first = await rpc(`select public.campus_set_login_name('zhaoliu') value`);
  const again = await rpc(`select public.campus_set_login_name('zhaoliu2') value`);
  await asOwner();
  if (!first.ok) throw new Error(JSON.stringify(first));
  if (again.error !== 'login_locked') throw new Error(JSON.stringify(again));
  return 'zhaoliu 写入成功，二次改写被拒';
});
await check('campus_my_flags 返回账号名与改密标记', async () => {
  await asOwner();
  await db.exec(`update campus_profiles set must_change_password = true where lower(login_name) = 'zhaoliu'`);
  await as('44444444-4444-4444-8444-444444444444');
  const f = await rpc(`select public.campus_my_flags() value`);
  await asOwner();
  if (f.login_name !== 'zhaoliu' || f.must_change_password !== true) throw new Error(JSON.stringify(f));
  return JSON.stringify(f);
});

const failed = results.filter((r) => r.startsWith('FAIL'));
console.log(results.join('\n'));
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exitCode = failed.length ? 1 : 0;
