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

首次开通时，部署维护人需把已登录的系统管理员 Auth UID 手动加入受保护的管理员表；不要给前端 service key：

```sql
insert into public.campus_system_admins(auth_uid)
values ('替换为管理员的 Supabase Auth UID')
on conflict (auth_uid) do nothing;
```

校园版的找回密码流程使用邮箱一次性验证码。上线前需在 Supabase Auth 的密码重设邮件模板中发送 `{{ .Token }}` 验证码；默认只含重设链接的模板与页面的验证码输入方式不匹配。

本版执行 `12` 后才具备历史统计；它只建立历史表、函数和权限，不执行照片上传或清理。首次执行会把第一个完整上海自然日写成统计基线，之后重跑不会重置基线或历史。

### 13 号脚本（管理员建团队与授权负责人）

`13` 必须在 `12` 之后执行。它只做增量：把 `campus_teams.leader_profile_id` 改为可空，新增按日期的账号身份版本表、管理员精确查账号/建团队/授权函数，并替换 `campus_has_team_role`、`campus_my_context`、`campus_open_team_period` 等必要函数。**它不会重置 SQL-12 基线、任务版本、成员周期、团队或打卡历史；重跑安全。**

授权入口要求提交核对时的稳定 Auth UID、profile 和确认指纹；服务端在锁后重算确认内容（邮箱、UID、profile、有效身份、当前/待生效团队与班级关系、目标团队名称/代号/隐藏、上海当天、生效日期与模式）再比对，邮箱换 UID、关系变化或跨日会整笔拒绝并回滚。确认指纹是 jsonb 的 md5 一致性校验值，不是安全令牌。`campus_open_team_period` 只复用同角色旧周期；同团队不同角色会保留旧周期并把新角色从次日另开。`node sql/verify-campus-history.mjs --with-13` 用于验证 13 装载后旧历史流程仍通过。

如果以后重跑 `12-campus-history.sql`，它会把部分函数恢复成 12 的旧版本，因此必须在重跑 12 后再重跑一次 `13`。线上执行 13 前，先使用内部审批文件里的只读 preflight 查询核对基线、`leader_profile_id` 空值、开放负责人周期和函数 ACL；执行后再跑 postflight。回退不能删除真实团队、历史或权限记录；如果新建的空团队已经让 `leader_profile_id` 出现空值，就不能强行恢复 `not null`，只能保留可空并停用新增入口。

本版不执行 `11`；以下仅说明仓库内该脚本的用途，不代表本版已部署或已验收。`11` 依赖 Supabase 的 `pg_net`、`pg_cron` 和 Vault，并从 Vault 读取已由旧版 `07-retention.sql` 使用的 `service_role_key`。硬删除先清除数据库记录并把图片路径写入队列；只有 Storage 返回成功或对象已不存在，后台任务才标记图片已清理。`node sql/verify-campus.mjs` 在本地验证校园表、RPC 与 RLS；PGlite 不包含 Supabase Storage/Vault 元数据，以上 Supabase 侧策略与定时任务仍需在目标环境单独验收。
