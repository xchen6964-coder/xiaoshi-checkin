// 校园版数据模型、角色权限与 RPC 契约测试。仅在本地 PGlite 运行，不连接 Supabase。
// 运行：node sql/verify-campus.mjs
// Storage 的 bucket/policies 与 Vault + pg_net 清理 worker 需要 Supabase 环境，见 10/11-campus-*.sql。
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

async function expectError(name, fn, expected = '') {
  try {
    await fn();
    fail(name, '应当拒绝，但操作成功');
  } catch (error) {
    const message = String(error?.message || error);
    if (expected && !message.includes(expected)) fail(name, `错误原因不符：${message.split('\n')[0]}`);
    else pass(name, `→ ${message.split('\n')[0].slice(0, 72)}`);
  }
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

async function rpc(sql, params = []) {
  const result = await db.query(sql, params);
  return result.rows[0]?.value;
}

await db.exec(`create role anon; create role authenticated;
create schema storage;
create table storage.objects (bucket_id text not null, name text not null, metadata jsonb not null default '{}'::jsonb);`);
await db.exec(read('./08-campus-schema.sql'));
await db.exec(read('./09-campus-security.sql'));
pass('校园版 schema 与权限脚本可执行');

const tableCount = await scalar(`select count(*)::int n from information_schema.tables where table_schema='public' and table_name like 'campus_%'`);
if (tableCount >= 12) pass('校园版独立表已创建', `= ${tableCount}`);
else fail('校园版独立表已创建', `仅 ${tableCount} 张`);

const rlsCount = await scalar(`select count(*)::int n from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname like 'campus_%' and c.relkind='r' and c.relrowsecurity`);
if (rlsCount === tableCount) pass('所有校园业务表均启用 RLS', `= ${rlsCount}`);
else fail('所有校园业务表均启用 RLS', `启用 ${rlsCount}/${tableCount}`);

const TEAM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const TEAM_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const LEADER_A = '10000000-0000-4000-8000-000000000001';
const TEACHER_A = '10000000-0000-4000-8000-000000000002';
const TEACHER_B = '10000000-0000-4000-8000-000000000003';
const STUDENT_A = '10000000-0000-4000-8000-000000000004';
const STUDENT_B = '10000000-0000-4000-8000-000000000005';
const OUTSIDER = '10000000-0000-4000-8000-000000000006';
const PROFILE_LEADER = '20000000-0000-4000-8000-000000000001';
const PROFILE_TEACHER_A = '20000000-0000-4000-8000-000000000002';
const PROFILE_TEACHER_B = '20000000-0000-4000-8000-000000000003';
const PROFILE_STUDENT_A = '20000000-0000-4000-8000-000000000004';
const PROFILE_STUDENT_B = '20000000-0000-4000-8000-000000000005';
const PROFILE_OUTSIDER = '20000000-0000-4000-8000-000000000006';
const CLASS_A = '30000000-0000-4000-8000-000000000001';
const CLASS_B = '30000000-0000-4000-8000-000000000002';
const PLAN_TEAM_A = '40000000-0000-4000-8000-000000000001';
const PLAN_CLASS_A = '40000000-0000-4000-8000-000000000002';
const PLAN_SELECTED_B = '40000000-0000-4000-8000-000000000003';
const ITEM_TEAM_A = '50000000-0000-4000-8000-000000000001';
const ITEM_CLASS_A = '50000000-0000-4000-8000-000000000002';
const ITEM_SELECTED_B = '50000000-0000-4000-8000-000000000003';
const CHECKIN_A = '60000000-0000-4000-8000-000000000001';

await db.exec(`
insert into campus_system_admins(auth_uid) values ('${'admin-campus'}');
insert into campus_profiles(id,auth_uid,display_name,account_type) values
 ('${PROFILE_LEADER}','${LEADER_A}','负责人甲','team_leader'),
 ('${PROFILE_TEACHER_A}','${TEACHER_A}','老师甲','teacher'),
 ('${PROFILE_TEACHER_B}','${TEACHER_B}','老师乙','teacher'),
 ('${PROFILE_STUDENT_A}','${STUDENT_A}','学生甲','student'),
 ('${PROFILE_STUDENT_B}','${STUDENT_B}','学生乙','student'),
 ('${PROFILE_OUTSIDER}','${OUTSIDER}','外部学生','student');
insert into campus_teams(id,name,team_code,leader_profile_id) values
 ('${TEAM_A}','团队甲','TEAMA111','${PROFILE_LEADER}'),
 ('${TEAM_B}','团队乙','TEAMB222','${PROFILE_LEADER}');
insert into campus_team_members(team_id,profile_id,role) values
 ('${TEAM_A}','${PROFILE_LEADER}','team_leader'),
 ('${TEAM_A}','${PROFILE_TEACHER_A}','teacher'),
 ('${TEAM_B}','${PROFILE_TEACHER_A}','teacher'),
 ('${TEAM_A}','${PROFILE_TEACHER_B}','teacher'),
 ('${TEAM_A}','${PROFILE_STUDENT_A}','student'),
 ('${TEAM_B}','${PROFILE_STUDENT_B}','student');
insert into campus_classes(id,team_id,name,class_code,created_by) values
 ('${CLASS_A}','${TEAM_A}','甲班','CLASA111','${PROFILE_TEACHER_A}'),
 ('${CLASS_B}','${TEAM_B}','乙班','CLASSB222','${PROFILE_TEACHER_A}');
insert into campus_class_members(class_id,profile_id) values
 ('${CLASS_A}','${PROFILE_STUDENT_A}'), ('${CLASS_B}','${PROFILE_STUDENT_B}');
insert into campus_task_plans(id,team_id,title,scope,class_id,starts_on,created_by) values
 ('${PLAN_TEAM_A}','${TEAM_A}','团队任务','team',null,(now() at time zone 'Asia/Shanghai')::date,'${PROFILE_TEACHER_A}'),
 ('${PLAN_CLASS_A}','${TEAM_A}','甲班任务','class','${CLASS_A}',(now() at time zone 'Asia/Shanghai')::date,'${PROFILE_TEACHER_A}'),
 ('${PLAN_SELECTED_B}','${TEAM_B}','指定学生任务','selected_students','${CLASS_B}',(now() at time zone 'Asia/Shanghai')::date,'${PROFILE_TEACHER_A}');
insert into campus_task_recipients(task_plan_id,profile_id) values ('${PLAN_SELECTED_B}','${PROFILE_STUDENT_B}');
insert into campus_task_items(id,task_plan_id,title,deadline_time,weekdays) values
 ('${ITEM_TEAM_A}','${PLAN_TEAM_A}','团队子项','23:59',array[1,2,3,4,5,6,7]::smallint[]),
 ('${ITEM_CLASS_A}','${PLAN_CLASS_A}','班级子项','23:59',array[1,2,3,4,5,6,7]::smallint[]),
 ('${ITEM_SELECTED_B}','${PLAN_SELECTED_B}','指定子项','23:59',array[1,2,3,4,5,6,7]::smallint[]);
insert into campus_checkins(id,team_id,task_item_id,profile_id,checkin_date,task_title,due_at,state)
values ('${CHECKIN_A}','${TEAM_A}','${ITEM_TEAM_A}','${PROFILE_STUDENT_A}',(now() at time zone 'Asia/Shanghai')::date,'团队子项',now(),'on_time');
insert into storage.objects(bucket_id,name,metadata) values
 ('campus-checkins','campus/${TEAM_A}/${STUDENT_A}/existing/1.jpg','{"mimetype":"image/jpeg","size":1200}'::jsonb),
 ('campus-checkins','campus/${TEAM_A}/${STUDENT_A}/existing/thumb-1.jpg','{"mimetype":"image/jpeg","size":400}'::jsonb);
insert into campus_checkin_photos(checkin_id,path,thumb_path) values
 ('${CHECKIN_A}','campus/${TEAM_A}/${STUDENT_A}/existing/1.jpg','campus/${TEAM_A}/${STUDENT_A}/existing/thumb-1.jpg');
`);
pass('建立两团队、多个角色与班级测试数据');

await setIdentity(STUDENT_A);
await check('学生只能读自己的校园团队', async () => {
  const own = await scalar(`select count(*)::int n from campus_teams where id='${TEAM_A}'`);
  const other = await scalar(`select count(*)::int n from campus_teams where id='${TEAM_B}'`);
  if (own !== 1 || other !== 0) throw new Error(`own=${own}, other=${other}`);
  return '团队甲可见，团队乙不可见';
});
await check('学生可看本团队全部成员与打卡图', async () => {
  const members = await scalar(`select count(*)::int n from campus_team_members where team_id='${TEAM_A}'`);
  const checkins = await scalar(`select count(*)::int n from campus_checkins where team_id='${TEAM_A}'`);
  const photos = await scalar(`select count(*)::int n from campus_checkin_photos`);
  if (members !== 4 || checkins !== 1 || photos !== 1) throw new Error(`members=${members}, checkins=${checkins}, photos=${photos}`);
  return '团队成员、打卡和图片可见';
});
await check('学生只看到分配给自己的团队/班级任务', async () => {
  const own = await scalar(`select count(*)::int n from campus_task_plans`);
  if (own !== 2) throw new Error(`期望 2 个计划，得到 ${own}`);
  return '团队任务与所属班级任务可见，其他团队的指定任务不可见';
});
await expectError('学生不能直接写任务表', () => db.exec(`insert into campus_task_plans(team_id,title,scope,created_by) values ('${TEAM_A}','越权','team','${PROFILE_STUDENT_A}')`));
await check('学生不能读取系统邀请码', async () => {
  const n = await scalar(`select count(*)::int n from campus_invite_codes`);
  if (n !== 0) throw new Error(`发现 ${n} 条邀请码`);
  return '0 条';
});

await setIdentity(OUTSIDER);
await check('外部学生看不到团队资料', async () => {
  const n = await scalar(`select count(*)::int n from campus_teams`);
  if (n !== 0) throw new Error(`发现 ${n} 个团队`);
  return '0 个';
});
await expectError('外部学生不能创建打卡', () => db.exec(`insert into campus_checkins(team_id,task_item_id,profile_id,checkin_date,task_title,due_at,state) values ('${TEAM_A}','${ITEM_TEAM_A}','${PROFILE_OUTSIDER}', (now() at time zone 'Asia/Shanghai')::date,'伪造',now(),'on_time')`));

await setIdentity('admin-campus');
const studentCode = await rpc(`select public.campus_issue_invite('student',1,null,null) value`);
if (studentCode?.code) pass('系统管理员可创建限额学生邀请码', `max_uses=${studentCode.max_uses}`);
else fail('系统管理员可创建限额学生邀请码', JSON.stringify(studentCode));
await setIdentity('new-student-a');
await check('学生邀请码授予学生身份但不自动加入团队', async () => {
  const result = await rpc(`select public.campus_register_with_invite($1,$2) value`, [studentCode.code, '新学生甲']);
  const n = await scalar(`select count(*)::int n from campus_team_members where profile_id='${result.profile_id}' and active`);
  if (n !== 0 || result.account_type !== 'student') throw new Error(`role=${result.account_type}, memberships=${n}`);
  return '学生身份已建立，团队成员数为 0';
});
await setIdentity('new-student-b');
await check('邀请码用量达到上限后拒绝注册', async () => {
  const result = await rpc(`select public.campus_register_with_invite($1,$2) value`, [studentCode.code, '新学生乙']);
  if (result.error !== 'invite_invalid') throw new Error(`error=${result.error}`);
  return '名额已满的邀请码不再受理';
});

await setIdentity('guessing-user');
await check('错误邀请码在五次尝试后触发限速', async () => {
  const outcomes = [];
  for (let i = 0; i < 5; i++) {
    const result = await rpc(`select public.campus_register_with_invite($1,$2) value`, [`WRONG${i}`, '测试账号']);
    outcomes.push(result.error);
  }
  if (outcomes.slice(0, 4).some((x) => x !== 'invite_invalid') || outcomes[4] !== 'invite_rate_limited') {
    throw new Error(`outcomes=${JSON.stringify(outcomes)}`);
  }
  const locked = await rpc(`select public.campus_register_with_invite('ANYCODE','测试账号') value`);
  if (locked.error !== 'invite_rate_limited') throw new Error(`locked=${locked.error}`);
  return '5 次错误后锁定 15 分钟';
});
await check('未认证角色不能执行校园业务 RPC', async () => {
  const allowed = await scalar(`select (has_function_privilege('anon', 'public.campus_issue_invite(text,integer,uuid,timestamptz)', 'execute') or has_function_privilege('anon', 'public.campus_register_with_invite(text,text)', 'execute'))::int n`);
  if (allowed !== 0) throw new Error(`anon execute grants=${allowed}`);
  return 'anon 无业务函数执行权';
});

await setIdentity('new-student-a');
await check('学生使用公共团队代号加入团队', async () => {
  const result = await rpc(`select public.campus_join_team('TEAMA111') value`);
  if (result.team_id !== TEAM_A) throw new Error(`team=${result.team_id}`);
  return '加入团队甲';
});
await expectError('学生不能加入第二个团队', () => rpc(`select public.campus_join_team('TEAMB222') value`), 'already_in_team');

await setIdentity(TEACHER_A);
const newClass = await rpc(`select public.campus_create_class($1,$2) value`, [TEAM_A, '丙班']);
await setIdentity('new-student-a');
await check('学生能用班级代号加入班级', async () => {
  const result = await rpc(`select public.campus_join_class($1) value`, [newClass.class_code]);
  if (result.team_id !== TEAM_A || result.class_id !== newClass.class_id) throw new Error(JSON.stringify(result));
  const active = await scalar(`select count(*)::int n from campus_class_members where profile_id=(select id from campus_profiles where auth_uid='new-student-a') and active`);
  if (active !== 1) throw new Error(`active classes=${active}`);
  return '班级成员关系已建立';
});

await setIdentity('admin-campus');
const teacherCodeA = await rpc(`select public.campus_issue_invite('teacher',1,$1,null) value`, [TEAM_A]);
await setIdentity('new-teacher');
await check('教师邀请码创建教师身份并绑定指定团队', async () => {
  const result = await rpc(`select public.campus_register_with_invite($1,$2) value`, [teacherCodeA.code, '新教师']);
  if (result.account_type !== 'teacher' || result.team_id !== TEAM_A) throw new Error(JSON.stringify(result));
  return '教师身份与团队甲绑定';
});
await setIdentity('admin-campus');
const teacherCodeB = await rpc(`select public.campus_issue_invite('teacher',1,$1,null) value`, [TEAM_B]);
await setIdentity('new-teacher');
await check('同一老师可用第二个团队码加入另一个团队', async () => {
  const result = await rpc(`select public.campus_register_with_invite($1,$2) value`, [teacherCodeB.code, '新教师']);
  const n = await scalar(`select count(*)::int n from campus_team_members where profile_id='${result.profile_id}' and role='teacher' and active`);
  if (n !== 2) throw new Error(`active teams=${n}`);
  return '教师同时绑定两个团队';
});

await setIdentity('admin-campus');
const leaderCode = await rpc(`select public.campus_issue_invite('team_leader',2,null,null) value`);
await setIdentity('new-leader');
await check('负责人邀请码授予建队资格', async () => {
  const result = await rpc(`select public.campus_register_with_invite($1,$2) value`, [leaderCode.code, '新负责人']);
  if (result.account_type !== 'team_leader') throw new Error(`role=${result.account_type}`);
  return '负责人身份已建立';
});
const createdTeam = await rpc(`select public.campus_create_team('负责人团队') value`);
await expectError('负责人同时只能有一个在用团队', () => rpc(`select public.campus_create_team('第二团队') value`), 'active_team_limit_reached');
await check('负责人隐藏团队后可再建一个团队', async () => {
  await rpc(`select public.campus_hide_team($1) value`, [createdTeam.team_id]);
  const next = await rpc(`select public.campus_create_team('后续团队') value`);
  if (next.team_id === createdTeam.team_id) throw new Error('未创建新团队');
  return '旧团队已隐藏并保留，新团队创建成功';
});

await setIdentity(TEACHER_A);
const todayRow = (await db.query(`select (now() at time zone 'Asia/Shanghai')::date::text d`)).rows[0];
const plan = await rpc(`select public.campus_save_task_plan(null,$1,$2,'team',null,$3,'{}'::uuid[],$4::jsonb) value`, [
  TEAM_A,
  '批量任务计划',
  todayRow.d,
  JSON.stringify([
    { title: '阅读', deadline_time: '23:59', weekdays: [1, 2, 3, 4, 5, 6, 7] },
    { title: '运动', deadline_time: '23:59', weekdays: [1, 3, 5] }
  ])
]);
await check('老师可一次创建含多个子项及各自星期的计划', async () => {
  const n = await scalar(`select count(*)::int n from campus_task_items where task_plan_id='${plan.task_plan_id}' and active`);
  if (n !== 2 || plan.task_item_ids?.length !== 2) throw new Error(`active=${n}, returned=${plan.task_item_ids?.length}`);
  return '2 个子项保存，星期规则分别生效';
});

await setIdentity(TEACHER_A);
const due = (await db.query(`select ((now() at time zone 'Asia/Shanghai') - interval '23 hours')::date::text d,
                                    ((now() at time zone 'Asia/Shanghai') - interval '23 hours')::time::text t`)).rows[0];
const latePlan = await rpc(`select public.campus_save_task_plan(null,$1,$2,'team',null,$3,'{}'::uuid[],$4::jsonb) value`, [
  TEAM_A, '逾期测试', due.d,
  JSON.stringify([{ title: '逾期子项', deadline_time: due.t, weekdays: [1, 2, 3, 4, 5, 6, 7] }])
]);
await setIdentity(STUDENT_A);
await expectError('学生不能用虚构图片路径提交打卡', () => rpc(`select public.campus_submit_checkin($1,$2,$3::jsonb) value`, [
  latePlan.task_item_ids[0], due.d,
  JSON.stringify([{ path: `campus/${TEAM_A}/${STUDENT_A}/checkins/missing.jpg`, thumb_path: `campus/${TEAM_A}/${STUDENT_A}/checkins/missing-thumb.jpg` }])
]), 'photo_not_uploaded');
await asOwner();
await db.query(`insert into storage.objects(bucket_id,name,metadata) values ('campus-checkins',$1,'{"mimetype":"text/plain","size":1200}'::jsonb)`, [`campus/${TEAM_A}/${STUDENT_A}/checkins/not-image.txt`]);
await setIdentity(STUDENT_A);
await expectError('不接受非图片存储对象', () => rpc(`select public.campus_submit_checkin($1,$2,$3::jsonb) value`, [
  latePlan.task_item_ids[0], due.d,
  JSON.stringify([{ path: `campus/${TEAM_A}/${STUDENT_A}/checkins/not-image.txt` }])
]), 'photo_not_uploaded');
await asOwner();
await db.query(`insert into storage.objects(bucket_id,name,metadata) values
 ('campus-checkins',$1,'{"mimetype":"image/jpeg","size":1200}'::jsonb),
 ('campus-checkins',$2,'{"mimetype":"image/jpeg","size":400}'::jsonb)`, [
  `campus/${TEAM_A}/${STUDENT_A}/checkins/late.jpg`,
  `campus/${TEAM_A}/${STUDENT_A}/checkins/late-thumb.jpg`
]);
await setIdentity(STUDENT_A);
await check('截止后 24 小时内补交记录实际超时长', async () => {
  const result = await rpc(`select public.campus_submit_checkin($1,$2,$3::jsonb) value`, [
    latePlan.task_item_ids[0], due.d,
    JSON.stringify([{ path: `campus/${TEAM_A}/${STUDENT_A}/checkins/late.jpg`, thumb_path: `campus/${TEAM_A}/${STUDENT_A}/checkins/late-thumb.jpg`, width: 1200, height: 900, bytes: 200000 }])
  ]);
  if (result.state !== 'late' || result.late_seconds < 22 * 60 * 60 || result.late_seconds > 24 * 60 * 60) {
    throw new Error(`state=${result.state}, seconds=${result.late_seconds}`);
  }
  return `late_seconds=${result.late_seconds}`;
});

await expectError('补交超过 24 小时后关闭', async () => {
  await setIdentity(TEACHER_A);
  const due = (await db.query(`select ((now() at time zone 'Asia/Shanghai') - interval '26 hours')::date::text d,
                                      ((now() at time zone 'Asia/Shanghai') - interval '26 hours')::time::text t`)).rows[0];
  const latePlan = await rpc(`select public.campus_save_task_plan(null,$1,$2,'team',null,$3,'{}'::uuid[],$4::jsonb) value`, [
    TEAM_A, '超时测试', due.d,
    JSON.stringify([{ title: '超时子项', deadline_time: due.t, weekdays: [1, 2, 3, 4, 5, 6, 7] }])
  ]);
  await setIdentity(STUDENT_A);
  return rpc(`select public.campus_submit_checkin($1,$2,$3::jsonb) value`, [
    latePlan.task_item_ids[0], due.d,
    JSON.stringify([{ path: `campus/${TEAM_A}/${STUDENT_A}/checkins/too-late.jpg` }])
  ]);
}, 'checkin_window_closed');

await setIdentity(TEACHER_A);
await check('删除任务只隐藏当前任务列表并保留教师历史查询', async () => {
  await rpc(`select public.campus_task_action($1,'delete') value`, [latePlan.task_plan_id]);
  const planCount = await scalar(`select count(*)::int n from campus_task_plans where id='${latePlan.task_plan_id}'`);
  const itemCount = await scalar(`select count(*)::int n from campus_task_items where task_plan_id='${latePlan.task_plan_id}'`);
  if (planCount !== 1 || itemCount !== 1) throw new Error(`plans=${planCount},items=${itemCount}`);
  return '教师可读取隐藏任务的计划和子项历史';
});
await setIdentity(STUDENT_A);
await check('学生的当前任务列表不再显示已隐藏任务', async () => {
  const n = await scalar(`select count(*)::int n from campus_task_plans where id='${latePlan.task_plan_id}'`);
  if (n !== 0) throw new Error(`隐藏计划仍可见=${n}`);
  return '隐藏计划对学生不可见';
});

await asOwner();
const failCount = results.filter((x) => x.startsWith('FAIL')).length;
for (const line of results) console.log(line);
console.log(`TOTAL pass=${results.length - failCount} fail=${failCount}`);
await db.close();
if (failCount) process.exitCode = 1;
