# sql 执行顺序

全部脚本都是幂等的（`create or replace` / `if not exists` / 先 drop 再 create），**重跑安全**。

| 顺序 | 文件 | 作用 | 什么时候要重跑 |
|---|---|---|---|
| 1 | `01-schema.sql` | 10 张表、5 个枚举、索引与约束 | 表结构变了（新增列等） |
| 2 | `02-rls.sql` | 显式授权 + 行级权限策略 | 权限规则改了 |
| 3 | `03-functions.sql` | 16 个业务函数（前端 rpc 调用的全部入口） | **函数逻辑改了就要重跑**，否则库里还是旧版本 |
| 4 | `04-storage.sql` | 照片桶 `shared` + storage 策略 | 桶或照片权限改了 |
| 5 | `05-autoconfirm.sql` | 注册即确认（触发器 + 回填） | 控制台 Confirm email 又变回开启时 |
| 6 | `06-cron.sql` | pg_cron 每分钟跑提醒 | 定时任务丢了或改了频率 |
| 7 | `07-retention.sql` | 90 天前的照片自动清理（Vault 存 service key + pg_net 调 Storage） | 想改保留天数，或清理任务被删 |

`07` 有额外前置：先把 service key 存进 Vault（只需一次）

```sql
select vault.create_secret('你的 sb_secret_… 或 service_role JWT', 'service_role_key', '清理 90 天前照片用');
```

存完把编辑器内容清掉。函数从 Vault 读，密钥不会出现在任何表字段里。

## 本地验证

```bash
npm i                      # 只装测试用的两个包，站点本身没有构建
node sql/verify.mjs        # 23 项：表结构与约束
node sql/verify-rls.mjs    # 25 项：四种身份的行级权限
node sql/verify-fn.mjs     # 48 项：16 个函数 + 定时任务分支
node sql/verify-campus.mjs # 31 项：校园表、角色隔离、邀请限速/任务/图片提交（含图片用例，非照片回归不要直接跑）
node sql/verify-campus-history.mjs # 68 项：旧 08/09/12 历史回归（不调用照片）
node sql/verify-campus-history.mjs --with-13 # 68 项：08/09/12/13 组合回归，防 13 破坏原流程（不调用照片）
```

这些 SQL 套件跑在 WASM 版 PostgreSQL 上，不需要装数据库。适配层的契约测试和无头浏览器验收用本机 Edge/Chrome：

```bash
chrome --headless --dump-dom tests/adapter-test.html
node sql/verify-campus-admin.mjs   # 48 项：管理员建团队、精确查账号、确认指纹、同队角色周期、权限与幂等
node tests/campus-admin-run.mjs    # 35 项：真实 campus.js 页面 + 假后端，390/桌面、确认/取消/错误/待生效
```

## 改动函数后最容易忘的一步

`03-functions.sql` 是「代码」，改了本仓库却不重跑，线上库不会跟着变。
症状举例：cron 日志里 `ERROR: not_authenticated`，说明库里还是旧版 `enqueue_due_reminders`。

## 校园团队版（与旧版数据隔离）

校园团队版使用独立的 `campus_*` 表、权限函数和私有 Storage 桶，不改变旧版 `groups / users / tasks / checkins` 的含义。**本版校园验收执行 08、09、10、12，不执行 11、不做照片上传验收**。部署时先完成旧版 `01`–`07`，再按顺序执行：

| 顺序 | 文件 | 作用 |
|---|---|---|
| 8 | `08-campus-schema.sql` | 校园账号、团队、成员、班级、任务计划、子项、打卡照片及清理队列 |
| 9 | `09-campus-security.sql` | 邀请码、团队/班级加入、任务和打卡 RPC，及校园数据 RLS |
| 10 | `10-campus-storage.sql` | 建立 `campus-checkins` 私有桶，并按团队成员限制图片读写 |
| 11 | `11-campus-photo-retention.sql` | 管理员永久删除队列及 Storage 后台清理任务（本版不执行；校园版前端已关闭永久删除入口） |
| 12 | `12-campus-history.sql` | 历史统计正式实现：任务生效版本、成员日周期、精确基线、任务板与报表 RPC |
| 13 | `13-campus-admin-teams.sql` | 管理员新建团队（负责人可为空）、按完整邮箱精确查账号、授权负责人、身份/成员周期次日生效（**本轮只本地验证，未线上执行**） |
| 14 | `14-campus-accounts.sql` | 账号登录改造：`login_name`、管理员批量建号（直接写 `auth.users`，初始密码 123456）、学员用学生邀请码改密码、初始密码提示 |
| 15 | `15-campus-batch-roles.sql` | 批量建号支持教师/负责人：`campus_admin_create_account`（按角色绑团队）+ `campus_admin_team_overview`（全部团队与人数） |
| 16 | `16-campus-invite-teams.sql` | 教师邀请码一码多团队：`team_ids` 数组、`campus_issue_invite` 收数组、`campus_invite_public_info`、`campus_register_with_invite` 支持选团队 |
| 17 | `17-campus-teacher-today.sql` | 批量建的教师当天可用：把触发器写的次日成员周期提前到今天（负责人仍次日） |
| 18 | `18-campus-short-codes.sql` | 团队代号缩为 3 位数字、邀请码改为 6 位数字；旧团队代号经私有别名表兼容，旧邀请码、账号和成员关系保留；已撤销邀请码可由管理员删除其记录；教师注册后一次加入邀请码绑定的全部团队并在基线有效时当天可见 |
| 19 | `19-campus-members-directory.sql` | 学生入队当日可见任务；学生默认只看学生成员、管理员可逐队开放老师/负责人名单；负责人邀请码绑定空团队，旧式无团队负责人码继续兼容；教师码不选队并自动加入所有在用团队；新增管理员账号目录/重置密码，并在数据库端限制负责人只能布置本队任务 |
| 20 | `20-campus-optional-photo.sql` | 子打卡可设「不用图片，点一下完成」：`campus_task_items.requires_photo`、版本快照与任务板带该字段、提交打卡允许 0 张图（要求图片的仍强制 1–3 张） |

首次开通时，部署维护人需把已登录的系统管理员 Auth UID 手动加入受保护的管理员表；不要给前端 service key：

```sql
insert into public.campus_system_admins(auth_uid)
values ('替换为管理员的 Supabase Auth UID')
on conflict (auth_uid) do nothing;
```

校园版从 `14` 起不再依赖邮箱找回密码：登录用「账号或邮箱」，账号在后台映射成 `<账号>@students.xiaoshi.local` 的内部邮箱，只给 Supabase Auth 识别，不收信。学员忘密码用「账号 + 学生邀请码」重设；教师和管理员由维护人员在 Supabase 后台重置。

本版执行 `12` 后才具备历史统计；它只建立历史表、函数和权限，不执行照片上传或清理。首次执行会把第一个完整上海自然日写成统计基线，之后重跑不会重置基线或历史。

### 13 号脚本（管理员建团队与授权负责人）

`13` 必须在 `12` 之后执行。它只做增量：把 `campus_teams.leader_profile_id` 改为可空，新增按日期的账号身份版本表、管理员精确查账号/建团队/授权函数，并替换 `campus_has_team_role`、`campus_my_context`、`campus_open_team_period` 等必要函数。**它不会重置 SQL-12 基线、任务版本、成员周期、团队或打卡历史；重跑安全。**

授权入口要求提交核对时的稳定 Auth UID、profile 和确认指纹；服务端在锁后重算确认内容（邮箱、UID、profile、有效身份、当前/待生效团队与班级关系、目标团队名称/代号/隐藏、上海当天、生效日期与模式）再比对，邮箱换 UID、关系变化或跨日会整笔拒绝并回滚。确认指纹是 jsonb 的 md5 一致性校验值，不是安全令牌。`campus_open_team_period` 只复用同角色旧周期；同团队不同角色会保留旧周期并把新角色从次日另开。`node sql/verify-campus-history.mjs --with-13` 用于验证 13 装载后旧历史流程仍通过。

如果以后重跑 `12-campus-history.sql`，它会把部分函数恢复成 12 的旧版本，因此必须在重跑 12 后再重跑一次 `13`。线上执行 13 前，先使用内部审批文件里的只读 preflight 查询核对基线、`leader_profile_id` 空值、开放负责人周期和函数 ACL；执行后再跑 postflight。回退不能删除真实团队、历史或权限记录；如果新建的空团队已经让 `leader_profile_id` 出现空值，就不能强行恢复 `not null`，只能保留可空并停用新增入口。

本版不执行 `11`；以下仅说明仓库内该脚本的用途，不代表本版已部署或已验收。`11` 依赖 Supabase 的 `pg_net`、`pg_cron` 和 Vault，并从 Vault 读取已由旧版 `07-retention.sql` 使用的 `service_role_key`。硬删除先清除数据库记录并把图片路径写入队列；只有 Storage 返回成功或对象已不存在，后台任务才标记图片已清理。`node sql/verify-campus.mjs` 在本地验证校园表、RPC 与 RLS；PGlite 不包含 Supabase Storage/Vault 元数据，以上 Supabase 侧策略与定时任务仍需在目标环境单独验收。

### 14 号脚本（账号登录、批量建号、邀请码改密）

`14` 在 `13` 之后执行，整份可重复跑。它只做增量：`campus_profiles` 增加 `login_name` 与 `must_change_password`，新增 `campus_login_available`、`campus_admin_create_student`、`campus_reset_password_with_invite`、`campus_clear_must_change`、`campus_my_flags`、`campus_set_login_name` 六个函数，以及改密失败计数表 `campus_password_attempts`。不改团队、任务、打卡历史。

账号在后端映射为 `<账号>@students.xiaoshi.local` 的内部邮箱，只给 Supabase Auth 识别，不投递邮件。老邮箱账号不受影响，登录框填邮箱照旧。

**批量建号直接写 `auth.users` + `auth.identities`，属于 GoTrue 未公开的用法。** 函数按 `information_schema` 动态拼列，缺列不报错；但 Supabase 若改了口令校验方式就会失效。所以执行后必须走一次真实验收：

1. 管理员进「批量建号」，输入 1 个测试姓名，生成并创建。
2. 退出，用生成的账号 + `123456` 登录。
3. 登录成功 → 再测「忘记密码」：用账号 + 一个在用学生邀请码改成新密码，再用新密码登录。
4. 任一步失败，先在 SQL Editor 对比 `select * from auth.users where email like '%@students.xiaoshi.local'` 与一个正常注册账号的行差异。

回退：不删历史数据；把测试账号在 `campus_profiles` 置 `active=false` 即可停用，`login_name` 可置空回到邮箱登录。

本地测试：`node sql/verify-campus-accounts.mjs`（15 项，含假 auth 表、bcrypt 校验、限速与权限边界）。

### 15 号脚本（批量建号支持教师与负责人）

`15` 在 `14` 之后执行，可重复跑。新增两个函数：

1. `campus_admin_team_overview()`：一次返回全部团队、代号、是否隐藏、负责人名单、学生数、教师数、当前生效负责人数。管理员页面用它替代顶栏的单团队下拉。
2. `campus_admin_create_account(p_name, p_login, p_password, p_role, p_team_id)`：按角色建号。
   - `student`：不绑团队，与 14 一致。
   - `teacher`：必须传团队，建号即写 `campus_team_members(role='teacher')`，立即生效。
   - `team_leader`：必须传一个当前没有负责人的在用团队，写成员行并把 `campus_teams.leader_profile_id` 指向新档案，成员生效日为上海时间次日。

负责人只能建在空团队上，是为了避开「一个团队多负责人 + 次日生效」的既有规则冲突；要给已有负责人的团队加人，仍走「校园团队」页的授权流程。

本地测试：`node sql/verify-campus-batch-roles.mjs`（9 项：总览人数、教师入队、负责人空队与有负责人两个分支、学生不绑团队、权限与角色校验）。

### 16 号脚本（教师邀请码一码多团队）

`16` 在 `14` 之后执行，可重复跑。它把「一个教师码只能绑一个团队」改成「一个码绑多个团队」：

1. `campus_invite_codes` 增加 `team_ids uuid[]`；老码按 `team_id` 回填成单元素数组。
2. 约束放宽为：教师码 `team_id` 或 `team_ids` 至少有其一；学生码和负责人码不得带团队。
3. `campus_issue_invite` 增加 `p_team_ids` 参数，一次签发一个码；`team_id` 仍写第一个团队，兼容旧查询。
4. `campus_invite_public_info(code)` 匿名可调，只返回「这个码是什么类型、能进哪些团队」，注册页据此显示团队下拉。
5. `campus_register_with_invite` 增加 `p_team_id`：教师注册时选的团队必须在该码的团队列表内，否则报 `team_not_in_invite`。

注意：`campus_issue_invite` 与 `campus_register_with_invite` 都是**先 drop 旧签名再建新签名**，避免默认参数造成的重载歧义。重跑本文件即可，不影响已有邀请码与成员关系。

本地测试：`node sql/verify-campus-invite-teams.mjs`（8 项：一码两团队、学生码拒绝带团队、教师码必须有团队、匿名查团队、选列表内/外团队、老单团队码兼容）。


### 18 号脚本（团队短码、邀请码短码与教师自动入队）

`18` 在 `17` 之后执行，不替换 `08`–`17` 其他已安装表结构。脚本在一个事务里为已有团队分配 `001`–`999`，旧团队代号记入 RLS 保护且客户端不可直接访问的别名表，已有旧码可继续搜索加入。新团队按未占用数字顺序分配；号码用尽会明确拒绝，不会产生四位代码。

新的邀请码按 `000000`–`999999` 发放。历史邀请码、账号、团队绑定和成员关系保持不变，旧邀请码继续注册；删除已撤销的邀请码时会把该码留在私有禁用表，避免将来重新发给其他人。只有系统管理员可删除已撤销记录，删除不影响此前注册的账号或成员关系。

教师持多团队邀请码登记后，会自动加入其中全部在用团队，无需选择团队。若统计基线已启用，新成员的教师周期在当天开始；已隐藏团队导致整笔登记拒绝，不留下半成品账号关系。负责人原来的次日生效规则不变。

本地完整回归：`node sql/verify-campus-short-codes.mjs`（28 项，使用 PGlite 执行原脚本并重跑验证幂等、旧数据兼容、新码格式、教师当天上下文、管理员删除权限及容量边界；不连接线上）。

### 19 号脚本（成员名单、账号管理和团队任务权限）

`19` 在 `18` 之后执行。本地脚本 `node sql/verify-campus-members-directory.mjs` 覆盖幂等执行、新增/替换 RPC 的权限与安全属性、学生当天加入、团队人数、默认/授权成员名单、教师码自动加入全部在用团队、负责人码绑定空团队、次日生效和旧负责人码兼容、账号目录不泄漏 Auth 密码哈希、重置密码及负责人任务范围（10 项）。`node sql/verify-campus-short-codes.mjs` 仍需通过，保证 18 号脚本和原有邀请/账号关系无回归。

统计 CSV 的本地浏览器验收使用 `node tests/campus-history-run.mjs`：检查整段分页导出、含历史事实和基线完整性列、报表明细读取失败时不生成半份文件。该验收通过不等于线上数据环境已验证；本轮未连接线上 Supabase。
