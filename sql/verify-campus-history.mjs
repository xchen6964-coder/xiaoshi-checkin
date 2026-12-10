// 校园版历史统计 SQL-12 本地回归：PGlite 实际执行 SQL、函数、触发器与权限。
// 运行：node sql/verify-campus-history.mjs
// 不连接 Supabase，不调用照片上传/清理；仅创建 storage.objects 元数据占位以装载 09 的函数定义。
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
    else pass(name, `→ ${message.split('\n')[0].slice(0, 76)}`);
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

async function one(sql, params = []) {
  const result = await db.query(sql, params);
  return result.rows[0];
}

async function rpc(sql, params = []) {
  const result = await db.query(sql, params);
  return result.rows[0]?.value;
}

await db.exec(`create role anon; create role authenticated;
create schema storage;
create table storage.objects (bucket_id text not null, name text not null, metadata jsonb not null default '{}'::jsonb);`);
// 默认保留旧 12 回归；加 --with-13 再装载 13，验证 SQL-13 不破坏历史流程。
const WITH_13 = process.argv.includes('--with-13');
await db.exec(read('./08-campus-schema.sql'));
await db.exec(read('./09-campus-security.sql'));
await db.exec(read('./12-campus-history.sql'));
if (WITH_13) await db.exec(read('./13-campus-admin-teams.sql'));
pass(WITH_13 ? '08/09/12/13 脚本可执行' : '08/09/12 脚本可执行');

// 历史用例原本把 2026-12-09 写死为“今天”；日期推进后会把旧行为误报为失败。
// 这里按数据库的上海当天/次日/未来日取日期，历史夹具仍保持固定。
const TODAY = (await db.query(`select public.campus_shanghai_today()::text d`)).rows[0].d;
const TOMORROW = (await db.query(`select public.campus_period_effective_date()::text d`)).rows[0].d;
const FUTURE = (await db.query(`select ($1::date + 1)::text d`, [TODAY])).rows[0].d;

const BASELINE = '2026-12-01';
const TEAM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const TEAM_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const TEAM_BIG = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
const TEAM_NEW = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4';
const CLASS_A = '30000000-0000-4000-8000-000000000001';
const CLASS_B = '30000000-0000-4000-8000-000000000002';
const PROFILE_TEACHER = '20000000-0000-4000-8000-000000000002';
const PROFILE_LEADER = '20000000-0000-4000-8000-000000000001';
const PROFILE_A = '20000000-0000-4000-8000-000000000004';
const PROFILE_B = '20000000-0000-4000-8000-000000000005';
const PROFILE_C = '20000000-0000-4000-8000-000000000006';
const PROFILE_D = '20000000-0000-4000-8000-000000000008';
const PROFILE_OUT = '20000000-0000-4000-8000-000000000007';
const PROFILE_TEACHER_B = '20000000-0000-4000-8000-000000000009';
const PROFILE_NEW_LEADER = '20000000-0000-4000-8000-00000000000a';
const PLAN = '40000000-0000-4000-8000-000000000001';
const ITEM = '50000000-0000-4000-8000-000000000001';
const PLAN_OLD = '40000000-0000-4000-8000-000000000002';
const ITEM_OLD = '50000000-0000-4000-8000-000000000002';
const PLAN_BIG = '40000000-0000-4000-8000-000000000003';
const ITEM_BIG = '50000000-0000-4000-8000-000000000003';
const PLAN_B = '40000000-0000-4000-8000-000000000004';
const ITEM_B = '50000000-0000-4000-8000-000000000004';

// 固定基线，便于验证基线前/后与跨基线；真实部署由脚本写部署后首个完整日。
await asOwner();
await db.exec(`update campus_history_settings set baseline_date = '${BASELINE}' where id`);
pass('测试基线固定为 2026-12-01');

await asOwner();
await db.exec(`
insert into campus_system_admins(auth_uid) values ('admin-campus');
insert into campus_profiles(id,auth_uid,display_name,account_type) values
 ('${PROFILE_LEADER}','auth-leader','负责人','team_leader'),
 ('${PROFILE_TEACHER}','auth-teacher','老师甲','teacher'),
 ('${PROFILE_A}','auth-a','学生甲','student'),
 ('${PROFILE_B}','auth-b','学生乙','student'),
 ('${PROFILE_C}','auth-c','学生丙','student'),
 ('${PROFILE_D}','auth-d','学生丁','student'),
 ('${PROFILE_TEACHER_B}','auth-teacher-b','老师乙','teacher'),
 ('${PROFILE_NEW_LEADER}','auth-new-leader','新负责人','team_leader'),
 ('${PROFILE_OUT}','auth-out','外部学生','student');
insert into campus_teams(id,name,team_code,leader_profile_id) values
 ('${TEAM}','历史团队','HISTTEAM01','${PROFILE_LEADER}'),
 ('${TEAM_B}','换班组','HISTTEAM02','${PROFILE_LEADER}'),
 ('${TEAM_BIG}','大团队','HISTBIG03','${PROFILE_LEADER}'),
 ('${TEAM_NEW}','新建团队','HISTNEW04','${PROFILE_NEW_LEADER}');
insert into campus_team_members(team_id,profile_id,role) values
 ('${TEAM}','${PROFILE_LEADER}','team_leader'),
 ('${TEAM}','${PROFILE_TEACHER}','teacher'),
 ('${TEAM}','${PROFILE_A}','student'),
 ('${TEAM}','${PROFILE_B}','student'),
 ('${TEAM_B}','${PROFILE_C}','student'),
 ('${TEAM_B}','${PROFILE_TEACHER_B}','teacher'),
 ('${TEAM_NEW}','${PROFILE_NEW_LEADER}','team_leader');
insert into campus_classes(id,team_id,name,class_code,created_by) values
 ('${CLASS_A}','${TEAM}','甲班','HCLASS01','${PROFILE_TEACHER}'),
 ('${CLASS_B}','${TEAM}','乙班','HCLASS02','${PROFILE_TEACHER}');
insert into campus_class_members(class_id,profile_id) values
 ('${CLASS_A}','${PROFILE_A}'), ('${CLASS_A}','${PROFILE_B}'), ('${CLASS_B}','${PROFILE_C}');
insert into campus_team_members(team_id,profile_id,role,active) values
 ('${TEAM}','${PROFILE_C}','student',false),
 ('${TEAM}','${PROFILE_D}','student',false),
 ('${TEAM_B}','${PROFILE_D}','student',false);
`);

// 显式写入成员周期，模拟基线时已存在的稳定关系（先移除测试插入触发的次日周期）。
await db.exec(`delete from public.campus_membership_periods where source like 'trigger:%'`);
await db.exec(`
insert into campus_membership_periods(kind,team_id,profile_id,role,effective_from,source) values
 ('team','${TEAM}','${PROFILE_LEADER}','team_leader','2026-11-01','fixture'),
 ('team','${TEAM}','${PROFILE_TEACHER}','teacher','2026-11-01','fixture'),
 ('team','${TEAM}','${PROFILE_A}','student','2026-11-01','fixture'),
 ('team','${TEAM}','${PROFILE_B}','student','2026-11-01','fixture'),
 ('team','${TEAM_B}','${PROFILE_C}','student','2026-11-01','fixture'),
 ('team','${TEAM_B}','${PROFILE_TEACHER_B}','teacher','2026-11-01','fixture');
insert into campus_membership_periods(kind,class_id,profile_id,effective_from,source) values
 ('class','${CLASS_A}','${PROFILE_A}','2026-11-01','fixture'),
 ('class','${CLASS_A}','${PROFILE_B}','2026-11-01','fixture'),
 ('class','${CLASS_B}','${PROFILE_C}','2026-11-01','fixture');
insert into campus_task_plans(id,team_id,title,scope,class_id,starts_on,created_by) values
 ('${PLAN}','${TEAM}','旧标题','team',null,'2026-11-01','${PROFILE_TEACHER}'),
 ('${PLAN_OLD}','${TEAM}','旧计划','team',null,'2026-11-01','${PROFILE_TEACHER}'),
 ('${PLAN_B}','${TEAM_B}','换班任务','team',null,'2026-11-01','${PROFILE_TEACHER_B}');
insert into campus_task_items(id,task_plan_id,title,deadline_time,weekdays,position) values
 ('${ITEM}','${PLAN}','旧项目','20:00',array[1,2,3,4,5,6,7]::smallint[],0),
 ('${ITEM_OLD}','${PLAN_OLD}','旧项目','20:00',array[1,2,3,4,5,6,7]::smallint[],0),
 ('${ITEM_B}','${PLAN_B}','换班项目','20:00',array[1,2,3,4,5,6,7]::smallint[],0);
insert into campus_task_plan_versions(team_id,task_plan_id,effective_on,title,scope,starts_on,items,recipients,source) values
 ('${TEAM}','${PLAN}','2026-11-01','旧标题','team','2026-11-01',
  jsonb_build_array(jsonb_build_object('id','${ITEM}','title','旧项目','deadline_time','20:00','weekdays',to_jsonb(array[1,2,3,4,5,6,7]::smallint[]),'position',0)),
  array[]::uuid[],'fixture'),
 ('${TEAM}','${PLAN}','2026-12-05','新标题','team','2026-11-01',
  jsonb_build_array(jsonb_build_object('id','${ITEM}','title','新项目','deadline_time','21:00','weekdays',to_jsonb(array[1,2,3,4,5,6,7]::smallint[]),'position',0)),
  array[]::uuid[],'fixture');
insert into campus_checkins(team_id,task_item_id,profile_id,checkin_date,task_title,due_at,state,late_seconds,submitted_at) values
 ('${TEAM}','${ITEM}','${PROFILE_A}','2026-11-30','旧项目','2026-11-30 20:00+08','on_time',0,'2026-11-30 19:00+08'),
 ('${TEAM}','${ITEM}','${PROFILE_A}','2026-12-02','旧项目','2026-12-02 20:00+08','on_time',0,'2026-12-02 19:00+08'),
 ('${TEAM_B}','${ITEM_B}','${PROFILE_C}','2026-12-02','换班项目','2026-12-02 20:00+08','on_time',0,'2026-12-02 19:00+08'),
 ('${TEAM}','${ITEM}','${PROFILE_B}','2026-12-03','新项目','2026-12-03 21:00+08','late',600,'2026-12-03 21:10+08');
`);
pass('建立基线与跨版本、跨基线测试数据');

await setIdentity('auth-teacher');
await check('跨基线报表分成不完整与完整两段', async () => {
  const data = await rpc(`select public.campus_report_overview($1,'2026-11-29','2026-12-03') value`, [TEAM]);
  const seg = data.segments.map((x) => `${x.from}~${x.to}:${x.complete}`).join(',');
  if (seg !== '2026-11-29~2026-11-30:false,2026-12-01~2026-12-03:true') throw new Error(seg);
  return seg;
});
await check('完整段应打卡、已完成、未完成只算基线后', async () => {
  const c = (await rpc(`select public.campus_report_overview($1,'2026-11-29','2026-12-03') value`, [TEAM])).complete;
  if (c.expected !== 6 || c.done !== 2 || c.missing !== 4 || c.late_count !== 1) {
    throw new Error(JSON.stringify(c));
  }
  return `expected=${c.expected} done=${c.done} missing=${c.missing} late=${c.late_count}`;
});
await check('基线前只返回已有打卡事实，不含应打卡推算', async () => {
  const data = await rpc(`select public.campus_report_overview($1,'2026-11-29','2026-11-30') value`, [TEAM]);
  if (data.complete !== null) throw new Error('complete 应为 null');
  if (data.incomplete.facts !== 1 || data.incomplete.students !== 1 || data.incomplete.days !== 1) {
    throw new Error(JSON.stringify(data.incomplete));
  }
  return `facts=${data.incomplete.facts}`;
});
await asOwner();
await setIdentity('auth-teacher');
await check('基线前按班级筛选不伪造历史归属', async () => {
  const all = await rpc(`select public.campus_report_overview($1,'2026-11-29','2026-11-30') value`, [TEAM]);
  const filtered = await rpc(`select public.campus_report_overview($1,'2026-11-29','2026-11-30',$2) value`, [TEAM, CLASS_A]);
  const rows = await db.query(`select * from public.campus_report_rows($1,'2026-11-29','2026-11-30',$2,null,'fact',null,null,50)`, [TEAM, CLASS_A]);
  if (all.incomplete.facts !== 1 || all.incomplete.class_attribution !== 'unfiltered') throw new Error(JSON.stringify(all.incomplete));
  if (filtered.incomplete.facts !== 0 || filtered.incomplete.class_attribution !== 'incomplete') throw new Error(JSON.stringify(filtered.incomplete));
  if (rows.rows.length !== 0) throw new Error('按班级仍返回基线前事实 ' + rows.rows.length);
  return '不限班级保留 1 条事实；按班级返回 0 条并标记不完整';
});
await check('基线前事实的班级标为历史未知', async () => {
  const rows = await db.query(`select * from public.campus_report_rows($1,'2026-11-29','2026-11-30',null,null,'fact',null,null,50)`, [TEAM]);
  if (rows.rows.length !== 1 || rows.rows[0].class_id !== null || rows.rows[0].class_name !== '历史未知') {
    throw new Error(JSON.stringify(rows.rows[0]));
  }
  return 'class_id=null / 历史未知';
});
await asOwner();
await check('版本按日期切换：12-04 旧项目，12-05 新项目', async () => {
  const oldRow = await one(`select item_title from public.campus_report_expected_rows($1,'2026-12-04','2026-12-04') limit 1`, [TEAM]);
  const newRow = await one(`select item_title from public.campus_report_expected_rows($1,'2026-12-05','2026-12-05') limit 1`, [TEAM]);
  if (oldRow?.item_title !== '旧项目' || newRow?.item_title !== '新项目') {
    throw new Error(`old=${oldRow?.item_title} new=${newRow?.item_title}`);
  }
  return '12-04 旧项目 / 12-05 新项目';
});
await check('上海时区截止时间换算正确', async () => {
  const row = await one(`select due_at, to_char(due_at at time zone 'UTC','YYYY-MM-DD HH24:MI') utc
                           from public.campus_report_expected_rows($1,'2026-12-05','2026-12-05') limit 1`, [TEAM]);
  if (row?.utc !== '2026-12-05 13:00') throw new Error(`utc=${row?.utc}`);
  return `due_at=${row.due_at.toISOString?.() || row.due_at} utc=${row.utc}`;
});
await setIdentity('auth-teacher');
await check('92 天含首尾可查询', async () => {
  const end = (await one(`select ('2026-12-01'::date + 91)::text d`)).d;
  const data = await rpc(`select public.campus_report_overview($1,'2026-12-01',$2) value`, [TEAM, end]);
  if (!data.complete || data.complete.expected < 1) throw new Error(JSON.stringify(data.complete));
  return `12-01 ~ ${end}`;
});
await check('93 天范围拒绝', async () => {
  let raised = '';
  try {
    await rpc(`select public.campus_report_overview($1,'2026-12-01','2027-03-04') value`, [TEAM]);
  } catch (error) { raised = String(error.message || error); }
  if (!raised.includes('report_range_invalid')) throw new Error(raised || '未拒绝');
  return 'report_range_invalid';
});

await check('报表明细游标成对校验', async () => {
  let raised = '';
  try {
    await rpc(`select * from public.campus_report_rows($1,'2026-12-01','2026-12-03',null,null,null,'2026-12-01',null,200)`, [TEAM]);
  } catch (error) { raised = String(error.message || error); }
  if (!raised.includes('report_cursor_invalid')) throw new Error(raised || '未拒绝');
  return 'report_cursor_invalid';
});
await check('报表明细按日期+唯一键稳定分页且不重不漏', async () => {
  const first = await db.query(`select * from public.campus_report_rows($1,'2026-12-01','2026-12-03',null,null,null,null,null,2)`, [TEAM]);
  if (first.rows.length !== 2) throw new Error(`first=${first.rows.length}`);
  const last = first.rows[first.rows.length - 1];
  const second = await db.query(`select * from public.campus_report_rows($1,'2026-12-01','2026-12-03',null,null,null,$2,$3,10)`, [TEAM, last.row_date, last.row_key]);
  const all = first.rows.concat(second.rows);
  const keys = new Set(all.map((r) => `${r.row_date}|${r.row_key}`));
  if (keys.size !== all.length || all.length !== 6) throw new Error(`rows=${all.length} unique=${keys.size}`);
  if (second.rows[0].row_date < last.row_date) throw new Error('排序倒退');
  return `${all.length} 行，游标 ${last.row_date}/${last.row_key}`;
});
await check('未完成筛选只返回 missing', async () => {
  const rows = await db.query(`select * from public.campus_report_rows($1,'2026-12-01','2026-12-03',null,null,'missing',null,null,50)`, [TEAM]);
  if (rows.rows.length !== 4 || rows.rows.some((r) => r.kind !== 'missing')) throw new Error(`rows=${rows.rows.length}`);
  return `${rows.rows.length} 条未完成`;
});
await check('基线前事实以 fact 行进入导出源', async () => {
  const rows = await db.query(`select * from public.campus_report_rows($1,'2026-11-29','2026-12-03',null,null,'fact',null,null,50)`, [TEAM]);
  if (rows.rows.length !== 1 || rows.rows[0].complete !== false || rows.rows[0].row_date.toISOString().slice(0, 10) !== '2026-11-30') {
    throw new Error(JSON.stringify(rows.rows));
  }
  return '1 条基线前 fact';
});

// SQL-01 线上已应用的空值校验必须在 SQL-12 保留。
await setIdentity('auth-teacher');
await check('保存任务拒绝 SQL NULL/JSON null/object/空数组且原记录不变', async () => {
  await asOwner();
  const before = JSON.stringify((await db.query('select to_jsonb(p) p from campus_task_plans p where id=$1', [PLAN])).rows)
    + JSON.stringify((await db.query('select to_jsonb(i) i from campus_task_items i where task_plan_id=$1 order by id', [PLAN])).rows);
  await setIdentity('auth-teacher');
  for (const bad of [null, 'null', '{}', '[]']) {
    let raised = '';
    try {
      await rpc(`select public.campus_save_task_plan($1,$2,'不可保存','team',null,'${TODAY}',array[]::uuid[],$3::jsonb) value`, [PLAN, TEAM, bad]);
    } catch (error) { raised = String(error.message || error); }
    if (!raised.includes('task_items_required')) throw new Error('未拒绝 ' + JSON.stringify(bad) + ': ' + raised);
  }
  await asOwner();
  const after = JSON.stringify((await db.query('select to_jsonb(p) p from campus_task_plans p where id=$1', [PLAN])).rows)
    + JSON.stringify((await db.query('select to_jsonb(i) i from campus_task_items i where task_plan_id=$1 order by id', [PLAN])).rows);
  if (before !== after) throw new Error('拒绝后任务或子项发生变化');
  return '4 种空值均拒绝，计划与子项全字段不变';
});
await setIdentity('auth-teacher');

// 任务保存：今天仍旧、次日新；同日多次编辑合并。
await setIdentity('auth-teacher');
const created = await rpc(`select public.campus_save_task_plan(null,$1,'今日任务','team',null,$2,array[]::uuid[],$3::jsonb) value`, [
  TEAM, TODAY, JSON.stringify([{ title: '原项目', deadline_time: '18:00', weekdays: [1, 2, 3, 4, 5, 6, 7] }])
]);
await check('新建任务从开始日期生效', async () => {
  await asOwner();
  const v = await one(`select title,effective_on from public.campus_task_plan_versions where task_plan_id=$1 order by effective_on`, [created.task_plan_id]);
  if (v.title !== '今日任务' || v.effective_on.toISOString().slice(0, 10) !== TODAY) throw new Error(JSON.stringify(v));
  return `${TODAY} 今日任务`;
});
await setIdentity('auth-teacher');
const edited1 = await rpc(`select public.campus_save_task_plan($1,$2,'今日任务B','team',null,$3,array[]::uuid[],$4::jsonb) value`, [
  created.task_plan_id, TEAM, TODAY,
  JSON.stringify([{ id: created.task_item_ids[0], title: '改后项目B', deadline_time: '19:00', weekdays: [1, 2, 3, 4, 5, 6, 7] }])
]);
await check('已开始任务编辑：今天仍旧、次日新', async () => {
  await asOwner();
  const today = await one(`select title from public.campus_task_version_on($1,'${TODAY}')`, [created.task_plan_id]);
  const tomorrow = await one(`select title from public.campus_task_version_on($1,'${TOMORROW}')`, [created.task_plan_id]);
  if (today.title !== '今日任务' || tomorrow.title !== '今日任务B') throw new Error(`today=${today.title} tomorrow=${tomorrow.title}`);
  if (edited1.effective_on !== TOMORROW || edited1.pending !== true) throw new Error(JSON.stringify(edited1));
  return '今天今日任务 / 明天今日任务B';
});
await setIdentity('auth-teacher');
const edited2 = await rpc(`select public.campus_save_task_plan($1,$2,'今日任务C','team',null,$3,array[]::uuid[],$4::jsonb) value`, [
  created.task_plan_id, TEAM, TODAY,
  JSON.stringify([{ id: created.task_item_ids[0], title: '改后项目C', deadline_time: '20:00', weekdays: [1, 2, 3, 4, 5, 6, 7] }])
]);
await check('同日多次编辑只合并一份次日版本', async () => {
  await asOwner();
  const n = await scalar(`select count(*)::int n from public.campus_task_plan_versions where task_plan_id=$1 and effective_on='${TOMORROW}'`, [created.task_plan_id]);
  const v = await one(`select title,items from public.campus_task_plan_versions where task_plan_id=$1 and effective_on='${TOMORROW}'`, [created.task_plan_id]);
  if (n !== 1 || v.title !== '今日任务C' || v.items[0].title !== '改后项目C') throw new Error(`n=${n} title=${v.title}`);
  return '1 行 / 今日任务C';
});
await setIdentity('auth-teacher');
await check('任务板今天仍旧，次日版本由版本助手切换', async () => {
  const todayRows = (await db.query(`select * from public.campus_task_board($1,'${TODAY}')`, [TEAM])).rows
    .map((r) => r.campus_task_board || r.value || Object.values(r)[0])
    .filter((v) => v && v.id === created.task_plan_id);
  const today = todayRows[0];
  if (today?.title !== '今日任务' || today.items[0].deadline_time !== '18:00') throw new Error(JSON.stringify(today));
  await asOwner();
  const tomorrow = await one(`select * from public.campus_task_version_on($1,'${TOMORROW}')`, [created.task_plan_id]);
  if (tomorrow?.title !== '今日任务C' || tomorrow.items[0].title !== '改后项目C') throw new Error(JSON.stringify(tomorrow));
  return '今天 18:00 旧项目 / 明天版本 20:00 改后项目C';
});
await setIdentity('auth-teacher');
await check('未开始任务直接更新待生效版本', async () => {
  const start = (await one(`select ($1::date + 3)::text d`, [TODAY])).d;
  const p = await rpc(`select public.campus_save_task_plan(null,$1,'未来任务','team',null,$2,array[]::uuid[],$3::jsonb) value`, [
    TEAM, start, JSON.stringify([{ title: '未来项目', deadline_time: '22:00', weekdays: [1, 2, 3, 4, 5, 6, 7] }])
  ]);
  await rpc(`select public.campus_save_task_plan($1,$2,'未来任务B','team',null,$3,array[]::uuid[],$4::jsonb) value`, [
    p.task_plan_id, TEAM, start, JSON.stringify([{ id: p.task_item_ids[0], title: '未来项目B', deadline_time: '22:30', weekdays: [1, 2, 3, 4, 5, 6, 7] }])
  ]);
  await asOwner();
  const rows = await db.query(`select title,effective_on from public.campus_task_plan_versions where task_plan_id=$1 order by effective_on`, [p.task_plan_id]);
  if (rows.rows.length !== 1 || rows.rows[0].title !== '未来任务B' || rows.rows[0].effective_on.toISOString().slice(0, 10) !== start) {
    throw new Error(JSON.stringify(rows.rows));
  }
  return `1 行 ${start}`;
});

// 已开始任务连续把开始日推到未来：今天必须保留原版本，次日只合并一份待生效版。
await setIdentity('auth-teacher');
await check('已开始任务反复推迟开始日不覆盖今天版本', async () => {
  const futureStart = (await one(`select ($1::date + 5)::text d`, [TODAY])).d;
  const items = JSON.stringify([{ id: created.task_item_ids[0], title: '推迟项目', deadline_time: '21:00', weekdays: [1, 2, 3, 4, 5, 6, 7] }]);
  const first = await rpc(`select public.campus_save_task_plan($1,$2,'推迟一','team',null,$3,array[]::uuid[],$4::jsonb) value`, [
    created.task_plan_id, TEAM, futureStart, items
  ]);
  const second = await rpc(`select public.campus_save_task_plan($1,$2,'推迟二','team',null,$3,array[]::uuid[],$4::jsonb) value`, [
    created.task_plan_id, TEAM, futureStart, items
  ]);
  if (first.effective_on !== TOMORROW || second.effective_on !== TOMORROW) {
    throw new Error(`first=${first.effective_on} second=${second.effective_on}`);
  }
  await asOwner();
  const todayRow = await one(`select title,items from public.campus_task_version_on($1,'${TODAY}')`, [created.task_plan_id]);
  const tomorrowRow = await one(`select title,starts_on from public.campus_task_version_on($1,'${TOMORROW}')`, [created.task_plan_id]);
  if (todayRow?.title !== '今日任务' || todayRow.items[0]?.title !== '原项目') {
    throw new Error('今天的版本被覆盖：' + JSON.stringify(todayRow));
  }
  if (tomorrowRow?.title !== '推迟二' || tomorrowRow.starts_on.toISOString().slice(0, 10) !== futureStart) {
    throw new Error('次日版本不符：' + JSON.stringify(tomorrowRow));
  }
  const n = await scalar(`select count(*)::int n from public.campus_task_plan_versions where task_plan_id=$1 and effective_on >= '${TOMORROW}'`, [created.task_plan_id]);
  if (n !== 1) throw new Error('待生效版本数=' + n);
  return `今天仍是今日任务/原项目，明天唯一版本推迟二（开始 ${futureStart}）`;
});

// 跨日补交规则助手：按打卡日的版本给标题、截止和星期。
await check('跨日补交按打卡日版本读取规则', async () => {
  await asOwner();
  const row = await one(`select public.campus_version_item(public.campus_task_version_on($1,'2026-12-04'),$2) rule`, [PLAN, ITEM]);
  if (row.rule?.title !== '旧项目' || row.rule?.deadline_time !== '20:00') throw new Error(JSON.stringify(row.rule));
  return '12-04 旧项目 20:00';
});

// 成员 A→B→A 同一事务。
await asOwner();
await db.exec('begin');
await db.exec(`update campus_team_members set active=false where team_id='${TEAM}' and profile_id='${PROFILE_D}'`);
await db.exec(`update campus_team_members set active=true where team_id='${TEAM_B}' and profile_id='${PROFILE_D}'`);
await db.exec(`update campus_team_members set active=false where team_id='${TEAM_B}' and profile_id='${PROFILE_D}'`);
await db.exec(`update campus_team_members set active=true where team_id='${TEAM}' and profile_id='${PROFILE_D}'`);
await db.exec('commit');
await asOwner();
await check('A→B→A 同事务只留一个有效 A 周期', async () => {
  const open = await db.query(`select team_id,effective_from,effective_to from public.campus_membership_periods
                                where kind='team' and profile_id=$1 and effective_to is null order by effective_from`, [PROFILE_D]);
  const b = await scalar(`select count(*)::int n from public.campus_membership_periods
                           where kind='team' and profile_id=$1 and team_id=$2`, [PROFILE_D, TEAM_B]);
  const zero = await scalar(`select count(*)::int n from public.campus_membership_periods where effective_to <= effective_from`);
  if (open.rows.length !== 1 || open.rows[0].team_id !== TEAM || b !== 0 || zero !== 0) {
    throw new Error(`open=${JSON.stringify(open.rows)} b=${b} zero=${zero}`);
  }
  return `A 从 ${open.rows[0].effective_from.toISOString().slice(0, 10)} 起有效，B 无残留`;
});
await check('再次加入沿用原周期起点，不产生重复开放周期', async () => {
  await db.exec(`update campus_team_members set active=false where team_id='${TEAM}' and profile_id='${PROFILE_D}'`);
  await db.exec(`update campus_team_members set active=true where team_id='${TEAM}' and profile_id='${PROFILE_D}'`);
  const open = await db.query(`select effective_from from public.campus_membership_periods
                                where kind='team' and team_id=$1 and profile_id=$2 and effective_to is null`, [TEAM, PROFILE_D]);
  if (open.rows.length !== 1 || open.rows[0].effective_from.toISOString().slice(0, 10) !== TOMORROW) {
    throw new Error(JSON.stringify(open.rows));
  }
  return '仍为 1 个开放周期';
});
await check('当天换班次日才计入统计', async () => {
  // 学生丙自 11-01 在换班组；今天换到历史团队，今天仍算换班组，明天才算历史团队。
  await db.exec(`update campus_team_members set active=false where team_id='${TEAM_B}' and profile_id='${PROFILE_C}'`);
  await db.exec(`update campus_team_members set active=true where team_id='${TEAM}' and profile_id='${PROFILE_C}'`);
  const todayRole = await one(`select public.campus_team_role_on($1,$2,'${TODAY}') role, public.campus_team_role_on($3,$2,'${TODAY}') roleb`, [TEAM, PROFILE_C, TEAM_B]);
  const nextRole = await one(`select public.campus_team_role_on($1,$2,'${TOMORROW}') role, public.campus_team_role_on($3,$2,'${TOMORROW}') roleb`, [TEAM, PROFILE_C, TEAM_B]);
  if (todayRole.role !== null || todayRole.roleb !== 'student' || nextRole.role !== 'student' || nextRole.roleb !== null) {
    throw new Error(JSON.stringify({ todayRole, nextRole }));
  }
  return '今天换班组 / 明天历史团队';
});

// 换班当天：前端/SQL 历史按旧组，底层 RLS 也必须按同一上海日周期放行旧组；
// 管理权只随当天有效的 teacher/team_leader，不因新组 active 提前生效。
await asOwner();
await db.exec(`update campus_team_members set active=false where team_id='${TEAM_B}' and profile_id='${PROFILE_TEACHER_B}';
insert into campus_team_members(team_id,profile_id,role) values ('${TEAM}','${PROFILE_TEACHER_B}','teacher');`);
await setIdentity('auth-c');
await check('换班当天旧组的团队/成员/任务/打卡在底层 RLS 仍可读', async () => {
  const oldTeam = await scalar(`select count(*)::int n from campus_teams where id=$1`, [TEAM_B]);
  const newTeam = await scalar(`select count(*)::int n from campus_teams where id=$1`, [TEAM]);
  const oldMembers = await scalar(`select count(*)::int n from campus_team_members where team_id=$1`, [TEAM_B]);
  const newMembers = await scalar(`select count(*)::int n from campus_team_members where team_id=$1`, [TEAM]);
  const oldPlans = await scalar(`select count(*)::int n from campus_task_plans where team_id=$1`, [TEAM_B]);
  const oldCheckins = await scalar(`select count(*)::int n from campus_checkins where team_id=$1`, [TEAM_B]);
  const oldProfiles = await scalar(`select count(*)::int n from campus_profiles where id in ($1,$2)`, [PROFILE_C, PROFILE_TEACHER_B]);
  if (oldTeam !== 1 || newTeam !== 0 || oldMembers !== 3 || newMembers !== 0
      || oldPlans !== 1 || oldCheckins !== 1 || oldProfiles !== 2) {
    throw new Error(JSON.stringify({ oldTeam, newTeam, oldMembers, newMembers, oldPlans, oldCheckins, oldProfiles }));
  }
  return '旧组团队1/成员3(含历史不活跃行)/任务1/打卡1/资料2；新组均为0';
});
await check('换班当天学生不因旧周期获得管理权', async () => {
  const oldManage = await scalar(`select public.campus_can_manage_team($1)::int n`, [TEAM_B]);
  const newManage = await scalar(`select public.campus_can_manage_team($1)::int n`, [TEAM]);
  if (oldManage !== 0 || newManage !== 0) throw new Error(`old=${oldManage} new=${newManage}`);
  return '旧组/新组均无管理权';
});
await setIdentity('auth-teacher-b');
await check('老师换组当天旧组管理权仍在、新组次日才生效', async () => {
  const oldManage = await scalar(`select public.campus_can_manage_team($1)::int n`, [TEAM_B]);
  const newManage = await scalar(`select public.campus_can_manage_team($1)::int n`, [TEAM]);
  if (oldManage !== 1 || newManage !== 0) throw new Error(`old=${oldManage} new=${newManage}`);
  return '旧组可管理 / 新组当天不可管理';
});
await setIdentity('auth-new-leader');
await check('新建团队负责人当天即可读写和管理自己的团队', async () => {
  const team = await scalar(`select count(*)::int n from campus_teams where id=$1`, [TEAM_NEW]);
  const read = await scalar(`select public.campus_can_read_team($1)::int n`, [TEAM_NEW]);
  const manage = await scalar(`select public.campus_can_manage_team($1)::int n`, [TEAM_NEW]);
  if (team !== 1 || read !== 1 || manage !== 1) throw new Error(`team=${team} read=${read} manage=${manage}`);
  return '创建当天团队可见/可读/可管理';
});

await setIdentity('auth-c');
await expectError('当天新加入团队的学生不能读新队任务板', () => db.query(`select * from public.campus_task_board($1,'${TODAY}')`, [TEAM]), 'team_access_denied');
await expectError('当天新加入团队的学生不能读新队名单', () => db.query(`select * from public.campus_team_roster($1,'${TODAY}')`, [TEAM]), 'team_access_denied');
await expectError('普通学生不能读未来日期名单', () => db.query(`select * from public.campus_team_roster($1,'${FUTURE}')`, [TEAM]), 'date_out_of_scope');
await expectError('普通学生不能读很早以前名单', () => db.query(`select * from public.campus_team_roster($1,'2026-10-01')`, [TEAM]), 'date_out_of_scope');

// 权限：学生、外部、anon、老师、负责人、管理员。
await setIdentity('auth-a');
await expectError('学生不能读取管理报表', () => rpc(`select public.campus_report_overview($1,'2026-12-01','2026-12-02') value`, [TEAM]), 'team_manager_required');
await expectError('学生不能读取报表明细', () => db.query(`select * from public.campus_report_rows($1,'2026-12-01','2026-12-02',null,null,null,null,null,10)`, [TEAM]), 'team_manager_required');
await setIdentity('auth-teacher');
await check('老师可读当日学生名单（与任务同一口径）', async () => {
  const rows = await db.query(`select * from public.campus_team_roster($1,'2026-12-02')`, [TEAM]);
  if (rows.rows.length !== 2) throw new Error(`roster=${rows.rows.length}`);
  return `2 名学生`;
});
await setIdentity('auth-a');
await check('学生可读本团队当日学生名单', async () => {
  const rows = await db.query(`select * from public.campus_team_roster($1,'${TODAY}')`, [TEAM]);
  if (rows.rows.length !== 2) throw new Error(`roster=${rows.rows.length}`);
  return '2 名学生';
});
await check('学生可读本团队当天任务板', async () => {
  const rows = await db.query(`select * from public.campus_task_board($1,'${TODAY}')`, [TEAM]);
  if (rows.rows.length < 1) throw new Error('空任务板');
  return `${rows.rows.length} 个任务`;
});
await expectError('学生不能读未来任务板', () => db.query(`select * from public.campus_task_board($1,'${FUTURE}')`, [TEAM]), 'date_out_of_scope');
await expectError('学生不能读未来团队上下文', () => db.query(`select public.campus_team_context($1,'${FUTURE}')`, [TEAM]), 'date_out_of_scope');
await expectError('学生不能为未来日期取本人上下文', () => rpc(`select public.campus_my_context('${FUTURE}') value`), 'date_out_of_scope');
await expectError('学生不能读过早任务板', () => db.query(`select * from public.campus_task_board($1,'2026-10-01')`, [TEAM]), 'date_out_of_scope');
await setIdentity('auth-out');
await expectError('外部学生不能读团队任务板', () => db.query(`select * from public.campus_task_board($1,'${TODAY}')`, [TEAM]), 'team_access_denied');
await setIdentity('auth-anon', 'anon');
await expectError('anon 不能读报表', () => rpc(`select public.campus_report_overview($1,'2026-12-01','2026-12-02') value`, [TEAM]), 'permission denied');
await expectError('anon 不能读任务板', () => db.query(`select * from public.campus_task_board($1,'${TODAY}')`, [TEAM]), 'permission denied');
await expectError('anon 不能读学生名单', () => db.query(`select * from public.campus_team_roster($1,'${TODAY}')`, [TEAM]), 'permission denied');
await setIdentity('auth-leader');
await check('负责人可读在用团队报表', async () => {
  const data = await rpc(`select public.campus_report_overview($1,'2026-12-02','2026-12-02') value`, [TEAM]);
  if (!data.complete) throw new Error('无完整段');
  return `expected=${data.complete.expected}`;
});
await setIdentity('auth-teacher');
await check('老师可读在用团队报表', async () => {
  const data = await rpc(`select public.campus_report_overview($1,'2026-12-02','2026-12-02') value`, [TEAM]);
  if (!data.complete) throw new Error('无完整段');
  return `expected=${data.complete.expected}`;
});

// 隐藏团队：老师拒绝、管理员可读。
await asOwner();
await db.exec(`update campus_teams set hidden=true, hidden_at=now() where id='${TEAM}'`);
await setIdentity('auth-teacher');
await expectError('隐藏团队老师不能读报表', () => rpc(`select public.campus_report_overview($1,'2026-12-01','2026-12-02') value`, [TEAM]), 'team_manager_required');
await setIdentity('auth-a');
await check('隐藏团队学生 RLS 下读不到任务和子项', async () => {
  const plans = await scalar(`select count(*)::int n from public.campus_task_plans where team_id=$1`, [TEAM]);
  const items = await scalar(`select count(*)::int n from public.campus_task_items i join public.campus_task_plans p on p.id=i.task_plan_id where p.team_id=$1`, [TEAM]);
  if (plans !== 0 || items !== 0) throw new Error(`plans=${plans} items=${items}`);
  return '计划和子项均为 0';
});
await expectError('隐藏团队学生不能读任务板', () => db.query(`select * from public.campus_task_board($1,'${TODAY}')`, [TEAM]), 'team_access_denied');
await expectError('隐藏团队学生不能读团队上下文', () => db.query(`select public.campus_team_context($1,'${TODAY}')`, [TEAM]), 'team_access_denied');
await setIdentity('admin-campus');
await check('系统管理员可读隐藏团队历史', async () => {
  const data = await rpc(`select public.campus_report_overview($1,'2026-12-02','2026-12-02') value`, [TEAM]);
  if (data.complete.expected !== 2) throw new Error(JSON.stringify(data.complete));
  return '隐藏团队 expected=2';
});
await asOwner();
await db.exec(`update campus_teams set hidden=false, hidden_at=null where id='${TEAM}'`);

// 12050 条明细：完整分页、唯一排序。
await asOwner();
await db.exec(`
insert into campus_profiles(auth_uid,display_name,account_type)
select 'big-' || i, '大' || lpad(i::text,3,'0'), 'student'
  from generate_series(1,241) i;
insert into campus_membership_periods(kind,team_id,profile_id,role,effective_from,source)
select 'team', '${TEAM_BIG}', p.id, 'student', '2026-11-01', 'fixture'
  from campus_profiles p where p.auth_uid like 'big-%';
insert into campus_task_plans(id,team_id,title,scope,class_id,starts_on,created_by)
values ('${PLAN_BIG}','${TEAM_BIG}','大任务','team',null,'2026-11-01','${PROFILE_TEACHER}');
insert into campus_team_members(team_id,profile_id,role)
values ('${TEAM_BIG}','${PROFILE_TEACHER}','teacher');
delete from campus_membership_periods
 where kind='team' and team_id='${TEAM_BIG}' and profile_id='${PROFILE_TEACHER}' and source like 'trigger:%';
insert into campus_membership_periods(kind,team_id,profile_id,role,effective_from,source)
values ('team','${TEAM_BIG}','${PROFILE_TEACHER}','teacher','2026-11-01','fixture');
insert into campus_task_items(task_plan_id,title,deadline_time,weekdays,position)
select '${PLAN_BIG}', '大项目' || i, '23:59', array[1,2,3,4,5,6,7]::smallint[], i - 1
  from generate_series(1,50) i;
`);
await db.exec(`
insert into campus_task_plan_versions(team_id,task_plan_id,effective_on,title,scope,starts_on,items,recipients,source)
select '${TEAM_BIG}', '${PLAN_BIG}', '2026-11-01', '大任务', 'team', '2026-11-01',
       jsonb_agg(jsonb_build_object('id', i.id, 'title', i.title, 'deadline_time', '23:59',
         'weekdays', to_jsonb(array[1,2,3,4,5,6,7]::smallint[]), 'position', i.position)
         order by i.position, i.id),
       array[]::uuid[], 'fixture'
  from campus_task_items i where i.task_plan_id = '${PLAN_BIG}';
insert into campus_checkins(team_id,task_item_id,profile_id,checkin_date,task_title,due_at,state,late_seconds,submitted_at)
select '${TEAM_BIG}', i.id, p.id, '2026-12-02', i.title, '2026-12-02 23:59+08', 'on_time', 0, '2026-12-02 20:00+08'
  from campus_profiles p
  cross join campus_task_items i
 where p.auth_uid like 'big-%' and i.task_plan_id = '${PLAN_BIG}';
`);
await setIdentity('auth-teacher');
await check('12050 条报表明细可完整分页', async () => {
  const seen = new Set();
  let cursorDate = null, cursorKey = null, pages = 0, total = 0;
  for (;;) {
    const rows = await db.query(`select * from public.campus_report_rows($1,'2026-12-02','2026-12-02',null,null,null,$2,$3,500)`,
      [TEAM_BIG, cursorDate, cursorKey]);
    pages += 1;
    total += rows.rows.length;
    rows.rows.forEach((r) => seen.add(`${r.row_date.toISOString().slice(0, 10)}|${r.row_key}`));
    if (!rows.rows.length) break;
    cursorDate = rows.rows[rows.rows.length - 1].row_date;
    cursorKey = rows.rows[rows.rows.length - 1].row_key;
    if (pages > 30) throw new Error('分页超过 30 页');
  }
  if (total !== 12050 || seen.size !== 12050) throw new Error(`total=${total} unique=${seen.size} pages=${pages}`);
  return `pages=${pages} total=${total}`;
});
await check('12050 条汇总完整', async () => {
  const c = (await rpc(`select public.campus_report_overview($1,'2026-12-02','2026-12-02') value`, [TEAM_BIG])).complete;
  if (c.expected !== 12050 || c.done !== 12050 || c.missing !== 0) throw new Error(JSON.stringify(c));
  return 'expected=12050 done=12050';
});

// 重跑幂等与回滚。
await asOwner();
const before = {
  baseline: (await one(`select baseline_date from public.campus_history_settings where id`)).baseline_date.toISOString().slice(0, 10),
  versions: await scalar(`select count(*)::int n from public.campus_task_plan_versions`),
  periods: await scalar(`select count(*)::int n from public.campus_membership_periods`)
};
await db.exec(read('./12-campus-history.sql'));
const after = {
  baseline: (await one(`select baseline_date from public.campus_history_settings where id`)).baseline_date.toISOString().slice(0, 10),
  versions: await scalar(`select count(*)::int n from public.campus_task_plan_versions`),
  periods: await scalar(`select count(*)::int n from public.campus_membership_periods`)
};
await check('SQL-12 重跑幂等且不重置基线/历史', async () => {
  if (before.baseline !== after.baseline || before.versions !== after.versions || before.periods !== after.periods) {
    throw new Error(JSON.stringify({ before, after }));
  }
  return `baseline=${after.baseline} versions=${after.versions} periods=${after.periods}`;
});
await check('事务回滚不留下半条版本', async () => {
  const beforeCount = await scalar(`select count(*)::int n from public.campus_task_plan_versions`);
  await db.exec('begin');
  await db.exec(`insert into public.campus_task_plan_versions(team_id,task_plan_id,effective_on,title,scope,starts_on,items,recipients,source)
    values ('${TEAM}','${PLAN}','2026-12-31','回滚标题','team','2026-11-01','[]'::jsonb,array[]::uuid[],'rollback-test')`);
  await db.exec('rollback');
  const afterCount = await scalar(`select count(*)::int n from public.campus_task_plan_versions`);
  if (beforeCount !== afterCount) throw new Error(`before=${beforeCount} after=${afterCount}`);
  return '回滚后数量不变';
});
await check('新增/替换函数 ACL 不允许 anon/public 执行', async () => {
  const sigs = [
    'public.campus_save_task_plan(uuid,uuid,text,text,uuid,date,uuid[],jsonb)',
    'public.campus_submit_checkin(uuid,date,jsonb)',
    'public.campus_profile_assigned_to_plan(uuid,uuid)',
    'public.campus_has_team_role(uuid,campus_member_role[])',
    'public.campus_can_read_team(uuid)',
    'public.campus_can_manage_team(uuid)',
    'public.campus_can_read_profile(uuid)',
    'public.campus_my_context(date)',
    'public.campus_team_context(uuid,date)',
    'public.campus_team_roster(uuid,date)',
    'public.campus_task_board(uuid,date)',
    'public.campus_report_overview(uuid,date,date,uuid,uuid)'
  ];
  let publicGrants = 0;
  for (const sig of sigs) {
    const anon = await scalar(`select has_function_privilege('anon',$1,'execute')::int n`, [sig]);
    const auth = await scalar(`select has_function_privilege('authenticated',$1,'execute')::int n`, [sig]);
    if (anon !== 0 || auth !== 1) throw new Error(sig + ' anon=' + anon + ' auth=' + auth);
  }
  publicGrants = await scalar(`select count(*)::int n
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    where n.nspname='public' and p.proname in (
      'campus_save_task_plan','campus_submit_checkin','campus_profile_assigned_to_plan',
      'campus_has_team_role','campus_can_read_team','campus_can_manage_team','campus_can_read_profile',
      'campus_my_context','campus_team_context','campus_team_roster','campus_task_board',
      'campus_report_overview')
      and a.grantee = 0 and a.privilege_type = 'EXECUTE'`);
  if (publicGrants !== 0) throw new Error('PUBLIC 仍有 EXECUTE: ' + publicGrants);
  return '12 个入口：anon/public 拒绝、authenticated 允许';
});
await check('被替换函数 owner 与原任务函数一致', async () => {
  const owners = await db.query(`select p.proname, pg_get_userbyid(p.proowner) owner
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname in ('campus_save_task_plan','campus_submit_checkin','campus_profile_assigned_to_plan','campus_task_action','campus_has_team_role','campus_can_read_team','campus_can_manage_team','campus_can_read_profile') order by p.proname`);
  const set = new Set(owners.rows.map((r) => r.owner));
  if (owners.rows.length !== 8 || set.size !== 1) throw new Error(JSON.stringify(owners.rows));
  return [...set][0];
});
await check('历史表客户端无直接读写权限', async () => {
  const grants = await scalar(`select count(*)::int n from information_schema.role_table_grants
                                where grantee in ('anon','authenticated')
                                  and table_name in ('campus_history_settings','campus_task_plan_versions','campus_membership_periods')`);
  const rls = await scalar(`select count(*)::int n from pg_class c join pg_namespace n on n.oid=c.relnamespace
                             where n.nspname='public' and c.relname in ('campus_history_settings','campus_task_plan_versions','campus_membership_periods')
                               and c.relrowsecurity`);
  if (grants !== 0 || rls !== 3) throw new Error(`grants=${grants} rls=${rls}`);
  return '0 条客户端授权，3 张表 RLS';
});

// 独立库验证：首次执行时，存量成员和任务会建立基线快照，重跑不变。
const db2 = new PGlite();
try {
  await db2.exec(`create role anon; create role authenticated;
create schema storage;
create table storage.objects (bucket_id text not null, name text not null, metadata jsonb not null default '{}'::jsonb);`);
  await db2.exec(read('./08-campus-schema.sql'));
  await db2.exec(read('./09-campus-security.sql'));
  await db2.exec(`
insert into campus_profiles(id,auth_uid,display_name,account_type) values
 ('90000000-0000-4000-8000-000000000001','old-leader','存量负责人','team_leader'),
 ('90000000-0000-4000-8000-000000000002','old-student','存量学生','student');
insert into campus_teams(id,name,team_code,leader_profile_id)
values ('90000000-0000-4000-8000-000000000010','存量团队','OLDHIST01','90000000-0000-4000-8000-000000000001');
insert into campus_team_members(team_id,profile_id,role) values
 ('90000000-0000-4000-8000-000000000010','90000000-0000-4000-8000-000000000001','team_leader'),
 ('90000000-0000-4000-8000-000000000010','90000000-0000-4000-8000-000000000002','student');
insert into campus_teams(id,name,team_code,leader_profile_id)
values ('90000000-0000-4000-8000-000000000011','换班团队','OLDHIST02','90000000-0000-4000-8000-000000000001');
insert into campus_team_members(team_id,profile_id,role,active) values
 ('90000000-0000-4000-8000-000000000011','90000000-0000-4000-8000-000000000002','student',false);
insert into campus_classes(id,team_id,name,class_code,created_by)
values ('90000000-0000-4000-8000-000000000020','90000000-0000-4000-8000-000000000010','存量班','OLDCLASS1','90000000-0000-4000-8000-000000000001');
insert into campus_class_members(class_id,profile_id) values ('90000000-0000-4000-8000-000000000020','90000000-0000-4000-8000-000000000002');
insert into campus_task_plans(id,team_id,title,scope,class_id,starts_on,created_by)
values ('90000000-0000-4000-8000-000000000030','90000000-0000-4000-8000-000000000010','存量任务','team',null,'2026-11-01','90000000-0000-4000-8000-000000000001');
insert into campus_task_items(task_plan_id,title,deadline_time,weekdays,position)
values ('90000000-0000-4000-8000-000000000030','存量子项','20:00',array[1,2,3,4,5,6,7]::smallint[],0);
`);
  await db2.exec(read('./12-campus-history.sql'));
  const first = await db2.query(`select
    (select baseline_date from campus_history_settings) baseline,
    (select count(*)::int from campus_task_plan_versions) versions,
    (select count(*)::int from campus_membership_periods) periods,
    (select effective_on from campus_task_plan_versions limit 1) seed_on`);
  const f = first.rows[0];
  await check('首次执行给存量任务和成员建立基线', async () => {
    if (f.versions !== 1 || f.periods !== 3) throw new Error(JSON.stringify(f));
    return `versions=1 periods=3 baseline=${f.baseline.toISOString().slice(0,10)}`;
  });
  await check('存量版本从部署当天开始，保证当天仍读旧规则', async () => {
    const today = (await db2.query(`select (now() at time zone 'Asia/Shanghai')::date::text d`)).rows[0].d;
    if (f.seed_on.toISOString().slice(0, 10) !== today) throw new Error(`seed=${f.seed_on} today=${today}`);
    return `seed_on=${today}`;
  });
  await db2.exec(read('./12-campus-history.sql'));
  const second = await db2.query(`select
    (select baseline_date from campus_history_settings) baseline,
    (select count(*)::int from campus_task_plan_versions) versions,
    (select count(*)::int from campus_membership_periods) periods`);
  const g = second.rows[0];
  await check('重跑不重复建立存量基线', async () => {
    if (g.baseline.getTime() !== f.baseline.getTime() || g.versions !== f.versions || g.periods !== f.periods) {
      throw new Error(JSON.stringify({ first: f, second: g }));
    }
    return '基线、版本、周期数量不变';
  });
  const today = (await db2.query(`select (now() at time zone 'Asia/Shanghai')::date::text d`)).rows[0].d;
  const tomorrow = (await db2.query(`select ($1::date + 1)::text d`, [today])).rows[0].d;
  await db2.exec('reset role');
  await db2.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ sub: 'old-student', role: 'authenticated' })]);
  await check('启用当天存量成员身份仍按当天旧团队', async () => {
    const role = await db2.query(`select public.campus_team_role_on($1,$2,$3)::text role`, ['90000000-0000-4000-8000-000000000010', '90000000-0000-4000-8000-000000000002', today]);
    const ctx = await db2.query(`select public.campus_my_context($1) value`, [today]);
    const memberships = ctx.rows[0].value.memberships || [];
    if (role.rows[0].role !== 'student' || !memberships.some((m) => m.team_id === '90000000-0000-4000-8000-000000000010')) {
      throw new Error(JSON.stringify({ role: role.rows[0], memberships }));
    }
    return '今天仍读存量团队周期';
  });
  await db2.exec('reset role');
  await db2.exec(`update campus_team_members set active=false where team_id='90000000-0000-4000-8000-000000000010' and profile_id='90000000-0000-4000-8000-000000000002';
update campus_team_members set active=true where team_id='90000000-0000-4000-8000-000000000011' and profile_id='90000000-0000-4000-8000-000000000002';`);
  await check('启用当天换班：今天旧团队、明天新团队', async () => {
    const oldToday = await db2.query(`select public.campus_team_role_on($1,$2,$3)::text role`, ['90000000-0000-4000-8000-000000000010', '90000000-0000-4000-8000-000000000002', today]);
    const newToday = await db2.query(`select public.campus_team_role_on($1,$2,$3)::text role`, ['90000000-0000-4000-8000-000000000011', '90000000-0000-4000-8000-000000000002', today]);
    const oldTomorrow = await db2.query(`select public.campus_team_role_on($1,$2,$3)::text role`, ['90000000-0000-4000-8000-000000000010', '90000000-0000-4000-8000-000000000002', tomorrow]);
    const newTomorrow = await db2.query(`select public.campus_team_role_on($1,$2,$3)::text role`, ['90000000-0000-4000-8000-000000000011', '90000000-0000-4000-8000-000000000002', tomorrow]);
    if (oldToday.rows[0].role !== 'student' || newToday.rows[0].role !== null || oldTomorrow.rows[0].role !== null || newTomorrow.rows[0].role !== 'student') {
      throw new Error(JSON.stringify({ oldToday: oldToday.rows[0], newToday: newToday.rows[0], oldTomorrow: oldTomorrow.rows[0], newTomorrow: newTomorrow.rows[0] }));
    }
    return '今天旧团队 / 明天新团队';
  });
  await check('启用当天退出仍按今天在场、明天离场', async () => {
    await db2.exec('reset role');
    await db2.exec(`update campus_team_members set active=false where team_id='90000000-0000-4000-8000-000000000011' and profile_id='90000000-0000-4000-8000-000000000002';`);
    const todayRole = await db2.query(`select public.campus_team_role_on($1,$2,$3)::text role`, ['90000000-0000-4000-8000-000000000010', '90000000-0000-4000-8000-000000000002', today]);
    const tomorrowRole = await db2.query(`select public.campus_team_role_on($1,$2,$3)::text role`, ['90000000-0000-4000-8000-000000000010', '90000000-0000-4000-8000-000000000002', tomorrow]);
    if (todayRole.rows[0].role !== 'student' || tomorrowRole.rows[0].role !== null) {
      throw new Error(JSON.stringify({ todayRole: todayRole.rows[0], tomorrowRole: tomorrowRole.rows[0] }));
    }
    return '今天仍在场 / 明天离场';
  });
} finally {
  await db2.close();
}

await asOwner();
const fails = results.filter((x) => x.startsWith('FAIL')).length;
for (const line of results) console.log(line);
console.log(`TOTAL pass=${results.length - fails} fail=${fails} mode=${WITH_13 ? '08/09/12/13' : '08/09/12'}`);
await db.close();
if (fails) process.exitCode = 1;
