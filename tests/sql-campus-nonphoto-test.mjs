// 校园版 SQL-01 审批稿（任务子项校验）回归：只加载 08/09 与审批稿，不依赖未提交草案。
// 不调用任何照片 RPC，不跑照片用例，不连接线上数据库。
// 运行：node tests/sql-campus-nonphoto-test.mjs
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const db = new PGlite();
const results = [];
const pass = (name, detail = '') => results.push(`PASS  ${name}${detail ? '  ' + detail : ''}`);
const fail = (name, detail = '') => results.push(`FAIL  ${name}  ${detail}`);

async function check(name, fn) {
  try {
    const detail = await fn();
    pass(name, detail || '');
  } catch (error) {
    fail(name, String(error && error.message || error).split('\n')[0]);
  }
}
async function expectError(name, fn, expected) {
  try {
    await fn();
    fail(name, '应当拒绝，但操作成功');
  } catch (error) {
    const message = String(error && error.message || error);
    if (expected && !message.includes(expected)) fail(name, '错误原因不符：' + message.split('\n')[0]);
    else pass(name, '→ ' + message.split('\n')[0].slice(0, 90));
  }
}
async function asOwner() {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claims', '', false)");
}
async function asUser(uid) {
  await db.exec('reset role');
  await db.exec('set role authenticated');
  await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub: uid, role: 'authenticated' })]);
}
async function scalar(sql, params = []) {
  const result = await db.query(sql, params);
  return result.rows[0] && result.rows[0].n;
}

const TEAM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const CLASS = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const PLAN = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
const ITEM = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4';
const P_LEADER = '10000000-0000-4000-8000-000000000001';
const P_TEACHER = '10000000-0000-4000-8000-000000000002';
const P_STUDENT_A = '10000000-0000-4000-8000-000000000003';
const AUTH_TEACHER = 'auth-campus-teacher';
const AUTH_STUDENT_A = 'auth-campus-student-a';

await db.exec(`create role anon; create role authenticated;
create schema storage;
create table storage.objects (bucket_id text not null, name text not null, metadata jsonb not null default '{}'::jsonb);`);
await db.exec(read('sql/08-campus-schema.sql'));
await db.exec(read('sql/09-campus-security.sql'));

await asOwner();
await db.exec(`
insert into campus_system_admins(auth_uid) values ('auth-campus-admin');
insert into campus_profiles(id,auth_uid,display_name,account_type) values
 ('${P_LEADER}','auth-campus-leader','负责人','team_leader'),
 ('${P_TEACHER}','${AUTH_TEACHER}','老师','teacher'),
 ('${P_STUDENT_A}','${AUTH_STUDENT_A}','学生甲','student');
insert into campus_teams(id,name,team_code,leader_profile_id) values ('${TEAM}','离线团队','OFFLINE1234567890OFFLINE1234567890','${P_LEADER}');
insert into campus_team_members(team_id,profile_id,role) values
 ('${TEAM}','${P_LEADER}','team_leader'),
 ('${TEAM}','${P_TEACHER}','teacher'),
 ('${TEAM}','${P_STUDENT_A}','student');
insert into campus_classes(id,team_id,name,class_code,created_by) values ('${CLASS}','${TEAM}','离线班','CLASSOFFLINE1234567890OFFLINE1','${P_TEACHER}');
insert into campus_class_members(class_id,profile_id) values ('${CLASS}','${P_STUDENT_A}');
insert into campus_task_plans(id,team_id,title,scope,class_id,starts_on,created_by) values
 ('${PLAN}','${TEAM}','离线任务','class','${CLASS}',(now() at time zone 'Asia/Shanghai')::date,'${P_TEACHER}');
insert into campus_task_items(id,task_plan_id,title,deadline_time,weekdays,position) values
 ('${ITEM}','${PLAN}','原子项','20:00','{1,2,3,4,5,6,7}',0);
`);

// 基线：09 里的原函数会把 p_items = NULL 当成“原子项全部停用”
await asUser(AUTH_TEACHER);
await check('加载 08/09 后函数为原始行为（NULL 会停用原子项）', async () => {
  const before = await scalar('select count(*)::int n from campus_task_items where task_plan_id=$1 and active', [PLAN]);
  await db.query("select public.campus_save_task_plan($1::uuid,$2::uuid,'离线任务','class',$3::uuid,current_date,'{}'::uuid[],null)", [PLAN, TEAM, CLASS]);
  const after = await scalar('select count(*)::int n from campus_task_items where task_plan_id=$1 and active', [PLAN]);
  await asOwner();
  await db.query('update campus_task_items set active=true where id=$1', [ITEM]);
  await asUser(AUTH_TEACHER);
  if (before === 1 && after === 0) return '1 → 0';
  throw new Error(`before=${before} after=${after}`);
});

await asOwner();
await db.exec(read('deliverables/校园版增量SQL-01-任务子项校验-审批稿-20261209.sql'));
await asUser(AUTH_TEACHER);

await expectError('审批稿拒绝 SQL NULL 且不改变原启用项', async () => {
  await db.query("select public.campus_save_task_plan($1::uuid,$2::uuid,'离线任务','class',$3::uuid,current_date,'{}'::uuid[],null)", [PLAN, TEAM, CLASS]);
}, 'task_items_required');
await check('NULL 被拒绝后原启用项仍为 1', async () => {
  const n = await scalar('select count(*)::int n from campus_task_items where task_plan_id=$1 and active', [PLAN]);
  if (n === 1) return '1';
  throw new Error('active=' + n);
});
await expectError('审批稿拒绝 JSON null', async () => {
  await db.query("select public.campus_save_task_plan($1::uuid,$2::uuid,'离线任务','class',$3::uuid,current_date,'{}'::uuid[],'null'::jsonb)", [PLAN, TEAM, CLASS]);
}, 'task_items_required');
await expectError('审批稿拒绝对象', async () => {
  await db.query("select public.campus_save_task_plan($1::uuid,$2::uuid,'离线任务','class',$3::uuid,current_date,'{}'::uuid[],'{}'::jsonb)", [PLAN, TEAM, CLASS]);
}, 'task_items_required');
await expectError('审批稿拒绝空数组', async () => {
  await db.query("select public.campus_save_task_plan($1::uuid,$2::uuid,'离线任务','class',$3::uuid,current_date,'{}'::uuid[],'[]'::jsonb)", [PLAN, TEAM, CLASS]);
}, 'task_items_required');
await check('审批稿允许正常子项数组', async () => {
  const items = JSON.stringify([{ id: ITEM, title: '原子项', deadline_time: '20:00', weekdays: [1,2,3,4,5,6,7] }]);
  const result = await db.query("select public.campus_save_task_plan($1::uuid,$2::uuid,'离线任务','class',$3::uuid,current_date,'{}'::uuid[],$4::jsonb) as value", [PLAN, TEAM, CLASS, items]);
  const n = await scalar('select count(*)::int n from campus_task_items where task_plan_id=$1 and active', [PLAN]);
  if (result.rows[0].value && n === 1) return '保存成功';
  throw new Error('保存失败 active=' + n);
});

const failures = results.filter((line) => line.startsWith('FAIL')).length;
console.log(results.join('\n'));
console.log(`\nTotal ${results.length} checks, ${failures} failures（仅覆盖 SQL-01，未执行线上 SQL）`);
process.exit(failures ? 1 : 0);
