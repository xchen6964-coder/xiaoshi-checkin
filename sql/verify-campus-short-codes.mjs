// SQL-18：在本地真实 PostgreSQL 引擎 PGlite 中验证迁移与权限，不连接线上。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const read = n => fs.readFileSync(new URL(n, import.meta.url), 'utf8');
const db = new PGlite({ extensions: { pgcrypto } });
const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push({ name, pass: true }); console.log('PASS ' + name); }
  catch (e) { results.push({ name, pass: false }); console.error('FAIL ' + name + ': ' + e.message); }
};
const owner = async () => { await db.exec('reset role'); await db.query("select set_config('request.jwt.claims','',false)"); };
const as = async (uid, role = 'authenticated') => {
  await db.exec('reset role'); await db.exec('set role ' + role);
  await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ sub: uid, role })]);
};
const one = async (s, p = []) => (await db.query(s, p)).rows[0];
const rpc = async (s, p = []) => (await one(s + ' value', p)).value;
const uid = n => '10000000-0000-4000-8000-' + String(n).padStart(12, '0');
const ADMIN = uid(1), T1 = uid(101), T2 = uid(102), T3 = uid(103), HIDDEN = uid(104);
const createAuth = async n => {
  await owner(); await db.query('insert into auth.users(id,email,email_confirmed_at) values ($1,$2,now())', [uid(n), `u${n}@example.test`]);
};
const register = async (n, code, team = null) => {
  await createAuth(n); await as(uid(n));
  return rpc('select public.campus_register_with_invite($1,$2,$3)', [code, '测试' + n, team]);
};

try {
  // 与 SQL-14/15/17 测试相同的 Auth 字段契约。
  await db.exec(`create role anon; create role authenticated;
    create schema storage; create table storage.objects(bucket_id text, name text, metadata jsonb default '{}');
    create schema auth;
    create table auth.users(instance_id uuid,id uuid primary key default gen_random_uuid(),aud text,role text,email text unique,
      encrypted_password text,email_confirmed_at timestamptz,confirmation_token text,recovery_token text,email_change text,
      email_change_token_new text,email_change_token_current text,phone_change text,phone_change_token text,reauthentication_token text,
      email_change_confirm_status smallint default 0,is_super_admin boolean default false,
      created_at timestamptz default now(),updated_at timestamptz default now(),raw_app_meta_data jsonb,raw_user_meta_data jsonb,
      is_sso_user boolean default false,is_anonymous boolean default false,banned_until timestamptz);
    create table auth.identities(id uuid primary key default gen_random_uuid(),user_id uuid,identity_data jsonb,provider text,
      provider_id text,last_sign_in_at timestamptz,created_at timestamptz default now(),updated_at timestamptz default now());`);
  for (const file of ['08-campus-schema.sql','09-campus-security.sql','12-campus-history.sql','13-campus-admin-teams.sql',
    '14-campus-accounts.sql','15-campus-batch-roles.sql','16-campus-invite-teams.sql','17-campus-teacher-today.sql']) await db.exec(read(file));
  await createAuth(1);
  await db.query('insert into campus_system_admins(auth_uid) values ($1)', [ADMIN]);
  await db.query(`insert into campus_teams(id,name,team_code,hidden,created_at) values
    ($1,'一队','OLD-TEAM-A',false,now()-interval '4 days'),($2,'二队','OLD-TEAM-B',false,now()-interval '3 days'),
    ($3,'三队','005',false,now()-interval '2 days'),($4,'隐藏队','HIDDEN-OLD',true,now()-interval '1 day')`, [T1,T2,T3,HIDDEN]);
  await db.exec('update campus_history_settings set baseline_date=public.campus_shanghai_today()-1');
  await as(ADMIN);
  const oldTeacher = await rpc('select public.campus_admin_create_account($1,$2,$3,$4,$5)', ['老教师','oldteacher','123456','teacher',T1]);
  assert(oldTeacher.ok);
  await owner();
  await db.query(`insert into campus_invite_codes(code,invite_type,team_id,team_ids,max_uses,used_count,created_by) values
    ('OLD-STUDENT','student',null,'{}',20,2,$1),
    ('OLD-TEACHER','teacher',$2,array[$2,$3]::uuid[],20,1,$1),
    ('OLD-SINGLE','teacher',$2,'{}',20,0,$1)`, [ADMIN,T1,T2]);
  const legacyInvites = (await db.query('select * from campus_invite_codes order by code')).rows;
  const legacyMembers = (await db.query('select * from campus_team_members order by id')).rows;
  const legacyProfiles = (await db.query('select * from campus_profiles order by id')).rows;
  const legacyPeriods = (await db.query('select * from campus_membership_periods order by id')).rows;

  await check('SQL-18 整份事务可执行', async () => { await db.exec(read('18-campus-short-codes.sql')); });
  await check('已有团队换三位码，已有005保持，隐藏队也占号', async () => {
    const rows = (await db.query('select id,team_code from campus_teams order by created_at')).rows;
    assert.deepEqual(rows.map(r => r.team_code), ['001','002','005','003']);
  });
  await check('迁移不改旧邀请码、账号、成员关系及历史周期', async () => {
    assert.deepEqual((await db.query('select * from campus_invite_codes order by code')).rows, legacyInvites);
    assert.deepEqual((await db.query('select * from campus_team_members order by id')).rows, legacyMembers);
    assert.deepEqual((await db.query('select * from campus_profiles order by id')).rows, legacyProfiles);
    assert.deepEqual((await db.query('select * from campus_membership_periods order by id')).rows, legacyPeriods);
  });
  await check('重跑SQL-18不重新编号、不损坏别名', async () => {
    const before = (await db.query('select * from campus_teams order by id')).rows;
    await db.exec(read('18-campus-short-codes.sql'));
    assert.deepEqual((await db.query('select * from campus_teams order by id')).rows, before);
    assert.equal((await one('select count(*)::int n from campus_team_code_aliases')).n, 3);
  });
  await check('新团队顺序领取004、006，数字不重复', async () => {
    await as(ADMIN);
    assert.equal((await rpc("select public.campus_admin_create_team('新队一')")).team_code, '004');
    assert.equal((await rpc("select public.campus_admin_create_team('新队二')")).team_code, '006');
  });
  let student, teacherCode, teacher;
  await check('旧学生码可注册，新旧团队码查到同队', async () => {
    student = await register(20, 'OLD-STUDENT');
    const old = (await db.query("select * from public.campus_lookup_team_code('OLD-TEAM-A')")).rows;
    const short = (await db.query("select * from public.campus_lookup_team_code('001')")).rows;
    assert.equal(old.length, 1); assert.deepEqual(old, short); assert.equal(old[0].team_id, T1);
  });
  await check('学生仍可用旧团队码加入，保留学生单团队规则', async () => {
    assert.equal((await rpc("select public.campus_join_team('OLD-TEAM-A')")).team_id, T1);
    await assert.rejects(() => rpc("select public.campus_join_team('002')"), /already_in_team/);
  });
  await check('隐藏队的旧码和新码都不可查', async () => {
    assert.equal((await db.query("select * from public.campus_lookup_team_code('HIDDEN-OLD')")).rows.length, 0);
    assert.equal((await db.query("select * from public.campus_lookup_team_code('003')")).rows.length, 0);
  });
  await check('三种角色新邀请码均为6位纯数字', async () => {
    await as(ADMIN);
    for (const type of ['student','teacher','team_leader']) {
      const r = await rpc('select public.campus_issue_invite($1,20,null,null,$2::uuid[])', [type, type === 'teacher' ? [T1,T2] : null]);
      assert.match(r.code, /^\d{6}$/);
      if (type === 'teacher') teacherCode = r;
    }
  });
  await check('教师一个码绑定两队，无需选团队，注册即加入全部团队', async () => {
    teacher = await register(21, teacherCode.code);
    assert.deepEqual(teacher.team_ids.sort(), [T1,T2].sort());
    await owner();
    const rows = (await db.query('select team_id,role from campus_team_members where profile_id=$1 and active order by team_id', [teacher.profile_id])).rows;
    assert.deepEqual(rows, [{team_id:T1,role:'teacher'},{team_id:T2,role:'teacher'}]);
    assert.equal((await one('select used_count from campus_invite_codes where id=$1', [teacherCode.id])).used_count, 1);
  });
  await check('教师注册当天两个团队的角色均为teacher', async () => {
    for (const t of [T1,T2]) assert.equal((await one('select public.campus_team_role_on($1,$2,public.campus_shanghai_today()) r', [t,teacher.profile_id])).r, 'teacher');
  });
  await check('教师注册当天登录上下文可见全部绑定团队及团队内容', async () => {
    await as(uid(21));
    const ctx = await rpc('select public.campus_my_context(null)');
    assert.deepEqual(ctx.teams.map(t => t.id).sort(), [T1,T2].sort());
    for (const t of [T1,T2]) assert.equal((await rpc('select public.campus_team_context($1,null)',[t])).team_id, t);
  });
  await check('重复使用同码不重复扣名额、不重复插成员', async () => {
    await assert.rejects(() => rpc('select public.campus_register_with_invite($1,$2)', [teacherCode.code,'重复']), /already_in_team/);
    await owner(); assert.equal((await one('select used_count from campus_invite_codes where id=$1',[teacherCode.id])).used_count, 1);
  });
  await check('老教师一码多团队仍可注册且一次全部绑定', async () => {
    const r = await register(22,'OLD-TEACHER'); assert.equal(r.team_ids.length, 2);
    assert.equal((await rpc('select public.campus_my_context(null)')).teams.length, 2);
  });
  await check('老单团队教师码team_ids为空仍可注册', async () => {
    const r = await register(23,'OLD-SINGLE'); assert.deepEqual(r.team_ids,[T1]);
  });
  await check('旧教师可用新码追加团队，已有关系和档案保持', async () => {
    await as(oldTeacher.auth_uid);
    await rpc('select public.campus_register_with_invite($1,$2)',[teacherCode.code,'旧教师']);
    assert.equal((await rpc('select public.campus_my_context(null)')).teams.length,2);
    await owner(); assert.equal((await one('select display_name from campus_profiles where id=$1',[oldTeacher.profile_id])).display_name,'老教师');
  });
  await check('选码外团队被拒，注册事务不留半条档案', async () => {
    await createAuth(24); await as(uid(24));
    await assert.rejects(() => rpc('select public.campus_register_with_invite($1,$2,$3)',[teacherCode.code,'越界',T3]), /team_not_in_invite/);
    await owner(); assert.equal((await one('select count(*)::int n from campus_profiles where auth_uid=$1',[uid(24)])).n,0);
  });
  await check('邀请码绑定团队已隐藏时拒绝并完整回滚', async () => {
    await db.query(`insert into campus_invite_codes(code,invite_type,team_id,team_ids,max_uses,created_by)
      values ('HIDDEN-INV','teacher',$1,array[$1,$2]::uuid[],5,$3)`,[T1,HIDDEN,ADMIN]);
    await createAuth(25); await as(uid(25));
    await assert.rejects(() => rpc("select public.campus_register_with_invite('HIDDEN-INV','测试')"), /team_not_found/);
    await owner(); assert.equal((await one('select count(*)::int n from campus_profiles where auth_uid=$1',[uid(25)])).n,0);
    assert.equal((await one("select used_count from campus_invite_codes where code='HIDDEN-INV'")).used_count,0);
  });
  await check('学生码仍只登记身份，不自动绑定团队', async () => {
    const r=await register(26,'OLD-STUDENT'); assert.deepEqual(r.team_ids,[]);
    assert.equal((await rpc('select public.campus_my_context(null)')).teams.length,0);
  });
  await check('未撤销邀请码不能删除', async () => {
    await as(ADMIN); await assert.rejects(() => rpc('select public.campus_delete_revoked_invite($1)',[teacherCode.id]), /invite_not_revoked/);
  });
  await check('普通用户不能删已撤销邀请码', async () => {
    await as(ADMIN); await rpc('select public.campus_revoke_invite($1)',[teacherCode.id]);
    await as(uid(21)); await assert.rejects(() => rpc('select public.campus_delete_revoked_invite($1)',[teacherCode.id]), /not_system_admin/);
  });
  await check('管理员可删除已撤销记录，账号与全部绑定保持', async () => {
    await owner(); const members = (await db.query('select * from campus_team_members order by id')).rows;
    const profiles = (await db.query('select * from campus_profiles order by id')).rows;
    await as(ADMIN); assert.equal((await rpc('select public.campus_delete_revoked_invite($1)',[teacherCode.id])).status,'deleted');
    await owner(); assert.equal((await one('select count(*)::int n from campus_invite_codes where id=$1',[teacherCode.id])).n,0);
    assert.deepEqual((await db.query('select * from campus_team_members order by id')).rows,members);
    assert.deepEqual((await db.query('select * from campus_profiles order by id')).rows,profiles);
    assert.equal((await one('select count(*)::int n from campus_retired_invite_codes where code=$1',[teacherCode.code])).n,1);
    await as(uid(21)); assert.equal((await rpc('select public.campus_my_context(null)')).teams.length,2);
  });
  await check('删除后的邀请码不能再注册，重复删除返回明确错误', async () => {
    await createAuth(27); await as(uid(27));
    assert.equal((await one('select public.campus_register_with_invite($1,$2) r',[teacherCode.code,'无效'])).r.error,'invite_invalid');
    await as(ADMIN); await assert.rejects(() => rpc('select public.campus_delete_revoked_invite($1)',[teacherCode.id]), /invite_not_found/);
  });
  await check('删除后的邀请码不会被重新签发', async () => {
    await owner(); const parts = await one('select public.campus_new_code($1) c',['invite']);
    // 强制随机候选命中已删除码；生成器必须拒绝，不能靠低概率碰撞通过测试。
    const hex=Number(teacherCode.code).toString(16).padStart(8,'0');
    const schemas = ['pg_catalog', 'public'];
    const originals = await Promise.all(schemas.map(s => one('select pg_get_functiondef($1::regprocedure) d', [s + '.gen_random_uuid()'])));
    const generator = (await one("select pg_get_functiondef('public.campus_new_code(text)'::regprocedure) d")).d;
    for (const schema of schemas) await db.exec(`create or replace function ${schema}.gen_random_uuid() returns uuid language sql as $$ select '${hex}-0000-4000-8000-000000000000'::uuid $$`);
    try {
      assert.equal((await one("select lpad((('x'||substr(replace(gen_random_uuid()::text,'-',''),1,8))::bit(32)::bigint%1000000)::text,6,'0') c")).c, teacherCode.code);
      await db.exec(generator); // 让本地引擎重新绑定替换后的随机函数。
      await assert.rejects(() => rpc("select public.campus_new_code('invite')"), /code_generation_failed/);
    } finally {
      for (const original of originals) await db.exec(original.d);
      await db.exec(generator);
    }
    assert.match(parts.c,/^\d{6}$/);
  });
  await check('内部表启用RLS、客户端无直接访问，写函数禁anon', async () => {
    await owner();
    for (const t of ['campus_team_code_aliases','campus_retired_invite_codes']) {
      assert.equal((await one('select relrowsecurity r from pg_class where oid=$1::regclass',[t])).r,true);
      assert.equal((await one("select has_table_privilege('authenticated',$1,'select,insert,update,delete') p",[t])).p,false);
    }
    for (const fn of ['campus_register_with_invite(text,text,uuid)','campus_issue_invite(text,integer,uuid,timestamptz,uuid[])','campus_delete_revoked_invite(uuid)']) {
      const p=await one("select has_function_privilege('anon',$1,'execute') a,has_function_privilege('authenticated',$1,'execute') u",['public.'+fn]);
      assert.equal(p.a,false);assert.equal(p.u,true);
    }
    const f=(await db.query("select proname,prosecdef,proconfig from pg_proc where proname in ('campus_new_code','campus_delete_revoked_invite','campus_register_with_invite')")).rows;
    assert(f.every(x=>x.prosecdef&&x.proconfig.includes('search_path=public, pg_temp')));
  });
  await check('教师无权签发邀请码或改其他团队关系', async () => {
    await as(uid(21));
    await assert.rejects(() => rpc("select public.campus_issue_invite('student',1)"), /not_system_admin/);
    await assert.rejects(() => db.query("insert into campus_team_members(team_id,profile_id,role) values ($1,$2,'teacher')",[T3,teacher.profile_id]),/permission denied/);
  });
  await check('新建班级仍沿用原代码格式', async () => {
    await as(uid(21));
    assert.match((await rpc("select public.campus_create_class($1,'测试班')",[T1])).class_code,/^[A-Fa-f0-9]{32}$/);
  });
  await check('001–999全部占满时明确报错，不产生第1000个团队', async () => {
    await owner();
    await db.exec(`begin; insert into campus_teams(name,team_code)
      select '容量测试',lpad(n::text,3,'0') from generate_series(1,999) n
      where not exists(select 1 from campus_teams where team_code=lpad(n::text,3,'0'));`);
    try { await assert.rejects(() => rpc("select public.campus_new_code('team')"), /team_code_capacity_exceeded/); }
    finally { await db.exec('rollback'); }
  });
} finally { await db.close(); }
const failed=results.filter(x=>!x.pass);
console.log(`RESULT ${results.length-failed.length}/${results.length} PASS`);
process.exitCode=failed.length?1:0;
