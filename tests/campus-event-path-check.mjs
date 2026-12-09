// 校园版事件路径对齐检查：data-act 是否有 click/change/submit 处理路径。
// 运行：node tests/campus-event-path-check.mjs
import fs from 'node:fs';

const s = fs.readFileSync('campus.js', 'utf8');
const acts = new Set([...s.matchAll(/data-act="([^"]+)"/g)].map((m) => m[1]).filter((act) => !act.includes('${')));
const clickActs = new Set([...s.matchAll(/action === '([^']+)'/g)].map((m) => m[1]));
const changeActs = new Set([...s.matchAll(/target\.matches\('\[data-act="([^"]+)"\]'\)/g)].map((m) => m[1]));
const formTypes = new Set([...s.matchAll(/type === '([^']+)'/g)].map((m) => m[1]));
const passive = new Set(['form-submit']);
const formActs = new Set(['login', 'register', 'complete-registration', 'send-recovery', 'verify-recovery', 'save-task-plan', 'issue-invite', 'submit-checkin']);

const unhandled = [...acts].filter((act) => !clickActs.has(act) && !changeActs.has(act) && !formActs.has(act) && !passive.has(act));
const unusedClick = [...clickActs].filter((act) => !acts.has(act) && !formTypes.has(act));
const hardDelete = /data-act="hard-delete|campus_admin_hard_delete/.test(s);

console.log('data-act 数量', acts.size);
console.log('click 处理', clickActs.size, 'change 处理', changeActs.size, 'submit 类型', formTypes.size);
console.log('未接处理:', unhandled.join(' ') || '无');
console.log('有处理无按钮:', unusedClick.join(' ') || '无');
console.log('永久删除代码:', hardDelete ? '存在' : '已移除');
const failures = unhandled.length + unusedClick.length + (hardDelete ? 1 : 0);
console.log(`\nTotal 4 checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
