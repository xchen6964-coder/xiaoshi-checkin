/* 小事打卡 · 校园团队版前端 */
(function () {
  'use strict';

  const cfg = window.APP_CONFIG || {};
  const cloud = window.SupabaseAdapter
    ? window.SupabaseAdapter.createClient({ url: cfg.supabaseUrl, key: cfg.supabaseKey })
    : null;
  const app = document.getElementById('campus-app');
  const toastEl = document.getElementById('campus-toast');
  const WEEK = ['一', '二', '三', '四', '五', '六', '日'];
  const READ_PAGE_SIZE = 500;
  const READ_ID_BATCH = 150;
  let renderSequence = 0;
  let overviewSequence = 0;
  const state = {
    session: null, profile: null, systemAdmin: false, memberships: [], teams: [], team: null,
    view: 'dashboard', busy: false, error: '', searchTeam: null, searchClass: null,
    editPlan: null, planClassId: '', planItems: [], pendingPhotos: [], pendingFullName: '', recoveryEmail: '', recoverySent: false, reportStart: today(), reportEnd: today(),
    filterDate: today(), studentFilter: '',
    adminTeamId: '', adminTeamName: '', adminFirstLeader: '', adminLeaderEmail: '',
    adminLookup: null, adminCreateError: '', adminGrantError: '', directoryRows: [], directoryAllRows: [], directoryLoaded: false, directorySearch: '', directoryTeam: '', directoryClass: '', directoryBusy: false, inviteRefreshKey: 0
  };

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function today() { return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }); }
  function timeLabel(value) { return String(value || '').slice(0, 5); }
  function dateLabel(value) { return value ? new Date(value + 'T00:00:00+08:00').toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric' }) : '—'; }
  function tomorrow() {
    const d = new Date(today() + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  }
  function taskEditHint(plan) {
    if (!plan) return '<div class="notice" style="margin-bottom:12px">发布后从所选开始日期生效；开始日期之前不会计入应打卡。</div>';
    if (plan.starts_on > today()) {
      return `<div class="notice" style="margin-bottom:12px">该任务尚未开始，本次修改会更新待生效版本，自 ${esc(dateLabel(plan.starts_on))} 00:00 生效。</div>`;
    }
    return `<div class="notice" style="margin-bottom:12px">保存后，标题、截止时间、星期和范围的修改将于 ${esc(dateLabel(tomorrow()))} 00:00 生效；今天及过去仍按原规则统计和打卡。</div>`;
  }
  function pct(done, total) { return total ? (done * 100 / total).toFixed(1) + '%' : '—'; }
  function fmtDuration(seconds) {
    const mins = Math.max(0, Math.floor(Number(seconds || 0) / 60));
    if (mins < 60) return mins + ' 分钟';
    const hours = Math.floor(mins / 60), rest = mins % 60;
    if (hours < 24) return hours + ' 小时' + (rest ? rest + ' 分钟' : '');
    return Math.floor(hours / 24) + ' 天' + (hours % 24 ? (hours % 24) + ' 小时' : '');
  }
  function isoWeekday(day) { const n = new Date(day + 'T12:00:00+08:00').getDay(); return n === 0 ? 7 : n; }
  function notify(message, duration) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    clearTimeout(notify.timer);
    notify.timer = setTimeout(() => { toastEl.hidden = true; }, duration || 2600);
  }
  function errText(error) {
    const msg = String((error && error.message) || error || '操作失败');
    const known = {
      not_authenticated: '请重新登录后再试', not_registered: '请先使用邀请码完成校园版登记',
      student_only: '此操作仅限学生账号', already_registered: '这个账号已经完成校园版登记',
      account_role_mismatch: '邀请码类型与当前账号身份不一致', invite_invalid: '邀请码无效或已撤销',
      invite_expired: '邀请码已过期', invite_limit_reached: '邀请码注册名额已用完',
      invite_rate_limited: '邀请码尝试次数过多，请 15 分钟后再试',
      photo_not_uploaded: '图片还没有成功上传，请重新选择后再提交',
      photo_thumbnail_not_uploaded: '图片缩略图还没有成功上传，请重新选择后再提交',
      team_code_invalid: '没有找到这个校园团队代号', class_code_invalid: '班级代号无效，或你还没有加入该班级所属团队',
      already_in_team: '学生账号目前只能加入一个校园团队', team_leader_only: '此操作仅限校园团队负责人',
      active_team_limit_reached: '请先隐藏当前团队，再创建新团队', team_manager_required: '只有已绑定该团队的老师或负责人可以操作',
      photo_count_invalid: '每次打卡需要上传 1 到 3 张图片', not_scheduled_day: '今天不在这项任务的打卡日内',
      checkin_window_closed: '补交时间已超过 24 小时', not_task_recipient: '这项任务没有分配给你',
      checkin_date_invalid: '打卡日期无效', task_not_active: '此任务已停止接收打卡',
      not_system_admin: '登录状态已变化或权限已失效，请重新登录后再试',
      invite_scope_invalid: '邀请码绑定范围不正确：教师码必须选择一个在用校园团队，学生码和负责人码不绑定团队。',
      team_name_invalid: '请输入 1–80 个字的校园团队名称',
      team_not_found: '没有找到这个校园团队',
      team_hidden: '这个校园团队已隐藏，不能再授权负责人',
      account_not_found: '没有找到这个已注册账号，请确认账号正确且已注册',
      account_ambiguous: '这个邮箱对应多个账号，请先联系维护人员处理',
      invalid_email: '请输入已注册账号或邮箱',
      auth_disabled: '这个邮箱账号已停用，不能授权为负责人',
      email_unconfirmed: '这个邮箱账号还没有确认，暂不能授权',
      account_disabled: '这个校园账号已停用，不能授权',
      already_leader: '这个账号已经是所选团队的负责人',
      leader_active_team_exists: '这个账号正在负责其他在用团队，请先处理原团队，不能直接覆盖或移交',
      leader_account_transition: '这个账号正在转为负责人，不能同时加入其他团队',
      lookup_stale: '账号资料在核对后发生了变化，请重新核对再确认',
      confirm_stale: '账号、关系或团队资料在核对后发生了变化，请重新核对再确认',
      lookup_required: '请先核对账号，再确认授权',
      invite_not_revoked: '请先撤销邀请码，再删除记录',
      invite_not_found: '这条邀请码记录已经不存在',
      team_code_capacity_exceeded: '3 位团队代号已用完，最多支持 999 个团队'
    };
    if (/invalid login credentials/i.test(msg)) return '账号或密码不对';
    if (/user already registered/i.test(msg)) return '这个账号已经注册，请直接登录或重置密码';
    if (/email not confirmed/i.test(msg)) return '账号还没有确认，请联系管理员';
    if (/rate limit|too many requests/i.test(msg)) return '操作太频繁，请稍后再试';
    const extra = {
      login_taken: '账号已被占用，请换一个', login_format: '账号需 3–20 位小写字母或数字',
      name_invalid: '姓名不合法', password_too_short: '密码至少 6 位',
      admin_only: '只有系统管理员能批量建号'
    };
    for (const key of Object.keys(extra)) if (msg.includes(key)) return extra[key];
    if (msg === 'invalid') return '账号或邀请码不对，请核对后重试';
    if (msg === 'rate_limited') return '输错次数太多，请 15 分钟后再试';
    if (msg === 'invite_required') return '请输入学员邀请码';
    for (const key of Object.keys(known)) if (msg.toLowerCase().includes(key)) return known[key];
    return msg;
  }
  async function query(builder) {
    const result = await builder;
    if (result.error) throw result.error;
    return result.data || [];
  }
  async function rpc(name, params) {
    const result = await cloud.database.rpc(name, params || {});
    if (result.error) throw result.error;
    if (result.data && result.data.error) {
      const detail = result.data.error;
      throw detail instanceof Error ? detail : new Error(String(detail));
    }
    return result.data;
  }
  function readAll(build, pageSize) {
    return cloud.database.fetchAll(build, { pageSize: pageSize || READ_PAGE_SIZE });
  }
  async function readByIds(table, cols, column, ids, refine, orders) {
    const unique = [...new Set((ids || []).filter(Boolean))];
    if (!unique.length) return [];
    const batches = [];
    for (let i = 0; i < unique.length; i += READ_ID_BATCH) batches.push(unique.slice(i, i + READ_ID_BATCH));
    const groups = await Promise.all(batches.map((batch) => readAll(() => {
      let q = cloud.database.from(table).select(cols).in(column, batch);
      if (refine) q = refine(q);
      (orders || []).forEach(([key, opts]) => { q = q.order(key, opts); });
      return q;
    })));
    return groups.reduce((all, rows) => all.concat(rows), []);
  }
  function teamStorageKey() {
    if (state.systemAdmin && state.session) return 'campus-admin-team-' + state.session.id;
    if (state.profile) return 'campus-team-' + state.profile.id;
    return '';
  }
  async function switchTeam(teamId) {
    const team = (state.teams || []).find((t) => t.id === teamId);
    if (!team) return false;
    state.team = team;
    const key = teamStorageKey();
    if (key) safeSet(key, team.id);
    state.selectedClass = '';
    state.reportClass = '';
    state.studentFilter = '';
    state.editPlan = null;
    state.planClassId = '';
    state.searchTeam = null;
    state.searchClass = null;
    return true;
  }
  async function sessionUser() {
    const result = await cloud.auth.getSession();
    if (result.error) throw result.error;
    return result.data && result.data.user ? result.data.user : null;
  }
  // 账号统一转小写；不带 @ 的账号映射到内部邮箱，只给 Supabase Auth 用来识别，不收信。
  function normalizeLogin(value) { return String(value || '').trim().toLowerCase(); }
  function loginToEmail(login) {
    const v = normalizeLogin(login);
    return v.indexOf('@') >= 0 ? v : v + '@students.xiaoshi.local';
  }
  const LOGIN_RE = /^[a-z0-9][a-z0-9._-]{2,19}$/;
  function input(name, label, value, opts) {
    const o = opts || {};
    return `<div class="field ${o.full ? 'full' : ''}"><label for="${esc(name)}">${esc(label)}</label><input class="input" id="${esc(name)}" name="${esc(name)}" type="${esc(o.type || 'text')}" ${o.act ? `data-act="${esc(o.act)}"` : ''} ${o.autocomplete ? `autocomplete="${esc(o.autocomplete)}"` : ''} value="${esc(value || '')}" ${o.required ? 'required' : ''} ${o.readonly ? 'readonly' : ''} ${o.placeholder ? `placeholder="${esc(o.placeholder)}"` : ''} ${o.min ? `min="${esc(o.min)}"` : ''} ${o.max ? `max="${esc(o.max)}"` : ''}></div>`;
  }
  function passwordInput(name, label, value) {
    const autocomplete = name === 'password' && label === '密码' ? 'current-password' : 'new-password';
    return `<div class="field"><label for="${esc(name)}">${esc(label)}</label><div class="password-wrap"><input class="input" id="${esc(name)}" name="${esc(name)}" type="password" autocomplete="${autocomplete}" required minlength="6" value="${esc(value || '')}" data-password><button class="btn password-toggle" type="button" data-act="toggle-password" data-target="${esc(name)}" aria-label="显示密码" aria-pressed="false"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M2.2 12s3.4-6.2 9.8-6.2 9.8 6.2 9.8 6.2-3.4 6.2-9.8 6.2S2.2 12 2.2 12Z"/><circle cx="12" cy="12" r="2.8"/><path class="eye-slash" d="m4 4 16 16"/></svg></button></div></div>`;
  }
  function primaryButton(label, action, extra) { return `<button class="btn btn-primary ${extra || ''}" type="submit" data-act="${action}">${esc(label)}</button>`; }

  async function resolveIdentity() {
    const user = await sessionUser();
    state.session = user;
    state.profile = null;
    state.systemAdmin = false;
    state.memberships = [];
    state.teams = [];
    state.team = null;
    state.studentFilter = '';
    if (!user) return;
    const context = await rpc('campus_my_context', { p_date: today() });
    state.profile = context.profile || null;
    state.mustChangePassword = false;
    state.loginName = '';
    if (state.profile) {
      try {
        const flags = await rpc('campus_my_flags');
        state.mustChangePassword = Boolean(flags && flags.must_change_password);
        state.loginName = (flags && flags.login_name) || '';
      } catch (_) { /* 老库没有这个函数时不影响登录 */ }
    }
    state.systemAdmin = Boolean(context.system_admin);
    state.memberships = (context.memberships || []).map((m) => ({ ...m, active: true }));
    state.teams = (context.teams || []).slice().sort((a, b) =>
      String(a.name).localeCompare(String(b.name), 'zh-CN') || String(a.id).localeCompare(String(b.id)));
    const key = teamStorageKey();
    const last = key ? safeGet(key) : '';
    state.team = state.teams.find((t) => t.id === last) || state.teams[0] || null;
    if (key && state.team) safeSet(key, state.team.id);
    if (!state.systemAdmin && !state.profile) state.view = 'unregistered';
  }
  function safeGet(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
  function safeSet(key, value) { try { localStorage.setItem(key, value); } catch (_) { /* session remains usable */ } }
  // 自动刷新：别人改了任务/打卡后，前台页面最多 60 秒自己更新；切回页面立即刷一次。
  // 输入中、编辑任务、上传打卡、弹层打开、正在请求时一律跳过，避免打断。
  let autoRefreshTimer = null;
  function canAutoRefresh() {
    if (!state.session || state.busy) return false;
    if (document.visibilityState !== 'visible') return false;
    if (state.view === 'login' || state.view === 'register' || state.view === 'forgot' || state.view === 'unregistered') return false;
    if (state.view === 'password' || state.view === 'submit-photo') return false;
    if (state.editPlan) return false;
    const active = document.activeElement;
    if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return false;
    if (document.querySelector('.sheet-mask:not([hidden])')) return false;
    return true;
  }
  // 多个标签页各自登录不同账号时，浏览器存储里只剩最后一个会话；
  // 这里定期对齐一次，发现当前登录账号变了就重新解析身份，避免拿旧身份去调管理员接口。
  async function syncSession() {
    if (!cloud || !state.session) return false;
    try {
      const res = await cloud.auth.getSession();
      const live = res && res.data && res.data.user ? res.data.user.id : '';
      const cur = state.session && state.session.user ? state.session.user.id : '';
      if (live !== cur) {
        await resolveIdentity();
        if (!state.session) state.view = 'login';
        await render();
        notify(live ? '已切换到当前浏览器登录的账号' : '登录已失效，请重新登录', 6000);
        return true;
      }
    } catch (_) { /* 离线时忽略 */ }
    return false;
  }
  async function autoRefresh() {
    if (await syncSession()) return;
    if (!canAutoRefresh()) return;
    const y = window.scrollY;
    await render();
    window.scrollTo(0, y);
  }
  function startAutoRefresh() {
    if (autoRefreshTimer) return;
    autoRefreshTimer = setInterval(() => { autoRefresh().catch(() => {}); }, 60000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') autoRefresh().catch(() => {});
    });
  }

  async function boot() {
    if (!cloud) {
      app.innerHTML = '<section class="auth-shell"><div class="auth-card"><h1>暂时无法打开</h1><p class="auth-sub">云服务连接组件没有加载成功。</p><button class="btn btn-primary" data-act="reload">重新加载</button></div></section>';
      return;
    }
    try {
      await resolveIdentity();
      if (!state.session) state.view = 'login';
      else if (!state.profile && !state.systemAdmin) state.view = 'unregistered';
      else state.view = state.systemAdmin && !state.profile ? 'invites' : 'dashboard';
      await render();
      startAutoRefresh();
    } catch (error) {
      console.error('[campus boot]', error);
      state.view = 'login';
      await render();
      notify(errText(error));
    }
  }

  function authFrame(title, subtitle, content) {
    app.innerHTML = `<section class="auth-shell"><div class="auth-card"><div class="brand-row"><div class="brand"><span class="brand-icon">小</span><span>小事打卡${title === '登录' ? '' : '<small class="brand-sub"> · 校园团队版</small>'}</span></div></div><h1>${title}</h1>${content}</div></section>`;
  }
  function renderLogin() {
    authFrame('登录', '用账号或邮箱进入校园团队', `<form data-form="login">${input('account', '账号', state.lastAccount || '', { autocomplete: 'username', required: true })}${passwordInput('password', '密码')}<div class="error">${esc(state.error)}</div>${primaryButton('登录', 'login', 'btn-block')}<div class="auth-links"><button class="btn-link" type="button" data-act="show-forgot">忘记密码</button><button class="btn-link" type="button" data-act="show-register">注册账号</button></div></form>`);
  }
  function renderRegister() {
    authFrame('创建账号', '填姓名、自设账号，再填管理员给的邀请码', `<form data-form="register">${input('full_name', '姓名', '', { required: true, max: 80, placeholder: '真实姓名或常用姓名' })}${input('login', '账号', '', { autocomplete: 'username', required: true, placeholder: '3–20 位小写字母或数字，如 zhangsan' })}<p class="help" data-login-hint>注册后不可修改</p>${passwordInput('password', '密码')}${passwordInput('confirm_password', '再次确认密码')}${input('invite_code', '邀请码', '', { required: true, placeholder: '6 位数字', act: 'invite-code' })}<div class="error">${esc(state.error)}</div>${primaryButton('注册并登录', 'register', 'btn-block')}<div class="auth-links"><span></span><button class="btn-link" type="button" data-act="show-login">返回登录</button></div></form>`);
  }
  function renderForgot() {
    authFrame('重置密码', '学员用账号 + 学员邀请码改密码', `<form data-form="reset-password">${input('login', '账号', '', { autocomplete: 'username', required: true, placeholder: '例如 zhangsan' })}${input('invite_code', '学员邀请码', '', { required: true, placeholder: '老师发的学生邀请码' })}${passwordInput('new_password', '新密码')}${passwordInput('confirm_password', '再次确认新密码')}<div class="error">${esc(state.error)}</div>${primaryButton('重设密码', 'reset-password', 'btn-block')}<div class="auth-links"><span></span><button class="btn-link" type="button" data-act="show-login">返回登录</button></div><p class="help">教师和管理员请联系维护人员重置密码。</p></form>`);
  }
  async function lookupInvite(rawCode) {
    const code = String(rawCode || '').trim().toUpperCase();
    state.registerInvite = null;
    if (code.length < 6) return;
    let info = null;
    try { info = await rpc('campus_invite_public_info', { p_code: code }); } catch (_) { info = null; }
    if (info && info.valid) state.registerInvite = info;
  }

  // 库里没装 SQL-16 时，注册函数还是 2 参数版本；这里自动退回，避免注册直接失败。
  async function registerWithInvite(code, fullName, teamId) {
    try {
      return await rpc('campus_register_with_invite', { p_code: code, p_full_name: fullName, p_team_id: teamId || null });
    } catch (error) {
      const message = String((error && error.message) || error);
      if (!/p_team_id|PGRST202|does not exist|schema cache/i.test(message)) throw error;
      return rpc('campus_register_with_invite', { p_code: code, p_full_name: fullName });
    }
  }

  function renderUnregistered() {
    authFrame('完成校园版登记', '账号已创建，但尚未绑定校园角色。请使用管理员发放的邀请码完成登记。', `<form data-form="register-existing">${input('full_name', '姓名', state.pendingFullName || (state.session && state.session.user_metadata && state.session.user_metadata.full_name), { required: true, max: 80 })}${input('invite_code', '邀请码', '', { required: true, placeholder: '输入管理员发放的邀请码', act: 'invite-code' })}<div class="error">${esc(state.error)}</div>${primaryButton('绑定校园身份', 'complete-registration', 'btn-block')}<p class="help auth-register-note">如果之前的邀请码无效，请用这个账号和密码登录后继续；也可以直接在此输入新的有效邀请码。</p><div class="auth-links"><span></span><button class="btn-link" type="button" data-act="logout">退出登录</button></div></form>`);
  }

  function navItems() {
    if (state.systemAdmin) return [['invites', '邀请码管理'], ['teams', '校园团队'], ['accounts', '批量建号'], ['directory', '账号管理'], ['reports', '打卡统计']];
    const role = state.profile && state.profile.account_type;
    if (role === 'student') return [['dashboard', '团队动态'], ['photos', '打卡'], ['join', '班级动态']];
    if (role === 'teacher') return [['dashboard', '团队动态'], ['classes', '班级打卡'], ['tasks', '任务管理'], ['teams', '我的团队'], ['reports', '统计导出']];
    return [['dashboard', '团队动态'], ['tasks', '布置任务'], ['teams', '团队设置'], ['reports', '统计导出']];
  }
  function mobileNavItems() {
    const role = state.profile && state.profile.account_type;
    if (role === 'student') return [['dashboard', '团队动态'], ['photos', '打卡'], ['join', '班级动态']];
    if (role === 'teacher') return [['dashboard', '团队动态'], ['classes', '班级打卡'], ['tasks', '任务'], ['reports', '统计']];
    return [['dashboard', '团队动态'], ['tasks', '布置任务'], ['teams', '团队设置'], ['reports', '统计']];
  }
  function roleText(role) { return ({ student: '学生', teacher: '老师', team_leader: '校园团队负责人' })[role] || (state.systemAdmin ? '系统管理员' : '校园成员'); }
  function navIcon(id) {
    const paths = {
      dashboard: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
      teams: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 21v-2a4 4 0 0 0-3-3.87"/><circle cx="9" cy="7" r="4"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
      accounts: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M20 8v6M17 11h6"/><circle cx="9" cy="7" r="4"/>',
      invites: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
      reports: '<path d="M3 3v18h18M8 16v-4M13 16V8M18 16V5"/>',
      classes: '<path d="M3 3h6a3 3 0 0 1 3 3v15a4 4 0 0 0-4-2H3zM21 3h-6a3 3 0 0 0-3 3v15a4 4 0 0 1 4-2h5z"/>',
      tasks: '<rect x="4" y="4" width="16" height="17" rx="2"/><path d="M9 2h6v4H9zM8 11h8M8 16h5"/>',
      photos: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1"/><path d="m21 15-5-5L5 21"/>',
      join: '<circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5"/>'
    };
    return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[id] || paths.dashboard}</svg>`;
  }
  function appShell(body) {
    const name = state.profile ? state.profile.display_name : (state.session && state.session.email) || '管理员';
    const choices = state.teams || [];
    // 管理员只在「打卡统计」需要单团队视角；批量建号、邀请码、团队管理页一律看全量。
    const showTeam = state.systemAdmin ? (state.view === 'reports' && choices.length > 0) : choices.length > 1;
    const teamControl = showTeam ? `<select class="select team-select" data-act="change-team" aria-label="切换校园团队">${choices.map((t) => `<option value="${t.id}" ${state.team && t.id === state.team.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>` : '';
    const role = state.systemAdmin && !state.profile ? '系统管理员' : roleText(state.profile && state.profile.account_type);
    const nav = navItems().map(([id, text]) => `<button type="button" class="nav-item ${state.view === id ? 'active' : ''}" data-act="navigate" data-view="${id}" ${state.view === id ? 'aria-current="page"' : ''}>${navIcon(id)}<span>${text}</span></button>`).join('');
    const mobileNav = mobileNavItems().map(([id, text]) => `<button type="button" class="nav-item ${state.view === id ? 'active' : ''}" data-act="navigate" data-view="${id}" ${state.view === id ? 'aria-current="page"' : ''}>${navIcon(id)}<span>${text}</span></button>`).join('');
    return `<div class="app-shell"><header class="topbar"><div class="brand"><span class="brand-icon">小</span><span>小事打卡<small class="brand-sub"> · 校园团队版</small></span></div><div class="topbar-actions">${teamControl}<details class="account-menu"><summary aria-label="${esc(name)}，${esc(role)}，账号菜单"><span class="avatar">${esc(String(name).slice(0, 1))}</span><span class="account-name">${esc(name)}<span class="account-role">${esc(role)}</span></span></summary><div class="account-popover"><button class="btn" type="button" data-act="open-password">改密码</button><button class="btn" type="button" data-act="logout">退出登录</button></div></details></div></header><div class="layout"><aside class="side-nav" aria-label="主导航">${nav}</aside><section class="content">${body}</section></div><nav class="mobile-nav" aria-label="主导航">${mobileNav}</nav></div>`;
  }

  async function render() {
    const sequence = ++renderSequence;
    state.error = '';
    const viewAtStart = state.view;
    const sessionAtStart = state.session;
    // 未登录时也要能进注册和找回密码，不能一律打回登录页
    if (state.view === 'login') return renderLogin();
    if (state.view === 'register') return renderRegister();
    if (state.view === 'forgot') return renderForgot();
    if (!state.session) return renderLogin();
    if (state.view === 'unregistered') return renderUnregistered();
    app.innerHTML = appShell('<div class="loading-state"><span class="spinner"></span><p>正在读取数据…</p></div>');
    let body;
    try {
      if (state.systemAdmin && state.view === 'invites') body = await renderInvites();
      else if (state.systemAdmin && state.view === 'accounts') { await loadTeamOverview(); body = renderAccounts(); }
      else if (state.systemAdmin && state.view === 'directory') body = await renderDirectory();
      else if (state.view === 'password') body = renderPassword();
      else if (state.view === 'dashboard') body = await renderDashboard();
      else if (state.view === 'join') body = await renderJoin();
      else if (state.view === 'photos') body = await renderPhotos();
      else if (state.view === 'submit-photo') body = await renderStudentSubmit();
      else if (state.view === 'teams') body = await renderTeams();
      else if (state.view === 'classes') body = await renderClasses();
      else if (state.view === 'tasks') body = await renderTasks();
      else if (state.view === 'reports') body = await renderReports();
      else body = await renderDashboard();
    } catch (error) {
      console.error('[campus render]', error);
      body = `<div class="card"><h2>读取失败</h2><p class="inline-error">${esc(errText(error))}</p><button class="btn" type="button" data-act="refresh">重试</button></div>`;
    }
    if (state.mustChangePassword && state.view !== 'password') {
      body = `<div class="notice notice-warn" style="margin-bottom:12px">你还在用初始密码 123456，建议现在改成自己的。<button class="btn btn-sm" type="button" data-act="open-password" style="margin-left:8px">改密码</button></div>` + body;
    }
    // 渲染期间视图或登录态变了，说明有更新的请求已经接管，丢弃这次结果，避免导航和内容对不上。
    if (sequence !== renderSequence || state.view !== viewAtStart || state.session !== sessionAtStart) return;
    app.innerHTML = appShell(body);
  }

  function selectTeamBanner(title, subtitle) {
    if (!state.team) {
      if (state.systemAdmin) {
        return `${pageHead(title, subtitle || '')}<div class="card"><div class="empty">当前没有可查看的校园团队。${state.teams.length ? '请在上方选择要查看的团队。' : '可以先新建校园团队并授权负责人，再查看统计。'}</div><div style="margin-top:12px"><button class="btn btn-primary" data-act="navigate" data-view="teams">管理校园团队</button></div></div>`;
      }
      return `<header class="page-head"><div><h1>${title}</h1><p>${subtitle || ''}</p></div></header><div class="card"><div class="empty">还没有加入或创建校园团队。${state.profile && state.profile.account_type === 'team_leader' ? '你可以先创建一个团队。' : ''}<div style="margin-top:12px">${state.profile && state.profile.account_type === 'team_leader' ? '<button class="btn btn-primary" data-act="navigate" data-view="teams">创建校园团队</button>' : '<button class="btn btn-primary" data-act="navigate" data-view="join">搜索并加入团队</button>'}</div></div></div>`;
    }
    return null;
  }
  async function teamContext(teamId, date, opts) {
    const withPhotos = !opts || opts.withPhotos !== false;
    const team = (state.teams || []).find((x) => x.id === (teamId || (state.team && state.team.id)));
    if (!team) return null;
    const day = date || state.filterDate || today();
    const weekStart = new Date(day + 'T12:00:00+08:00');
    weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
    const start = weekStart.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const [context, board, plans, checkins] = await Promise.all([
      rpc('campus_team_context', { p_team_id: team.id, p_date: day }),
      rpc('campus_task_board', { p_team_id: team.id, p_date: day }),
      readAll(() => cloud.database.from('campus_task_plans').select('*').eq('team_id', team.id).order('created_at', { ascending: false }).order('id')),
      readAll(() => cloud.database.from('campus_checkins').select('*').eq('team_id', team.id).gte('checkin_date', start).lte('checkin_date', day).order('submitted_at', { ascending: false }).order('id'))
    ]);
    let directory = [];
    let directoryError = '';
    let directoryCount = null;
    try {
      [directory, directoryCount] = await Promise.all([
        rpc('campus_team_member_directory', { p_team_id: team.id, p_date: day }),
        rpc('campus_team_member_count', { p_team_id: team.id, p_date: day })
      ]);
    }
    catch (error) { directoryError = errText(error); }
    const members = (context.members || []).map((m) => ({
      team_id: team.id, profile_id: m.profile_id, role: m.role,
      display_name: m.display_name, class_id: m.class_id, active: true
    }));
    const classes = context.classes || [];
    const classMembers = members.filter((m) => m.role === 'student' && m.class_id)
      .map((m) => ({ class_id: m.class_id, profile_id: m.profile_id, active: true }));
    const profiles = members.map((m) => ({ id: m.profile_id, display_name: m.display_name, account_type: m.role }));
    const plansShown = state.profile && state.profile.account_type === 'student' ? plans.filter((p) => p.state === 'active') : plans;
    const allItems = await readByIds('campus_task_items', '*', 'task_plan_id', plansShown.map((p) => p.id), null, [['task_plan_id'], ['position'], ['id']]);
    const items = allItems.filter((item) => item.active);
    const rosterStudents = members.filter((m) => m.role === 'student').map((m) => ({
      profile_id: m.profile_id, display_name: m.display_name, class_id: m.class_id, role: 'student'
    }));
    const boardPlans = (Array.isArray(board) ? board : []).map((plan) => Object.assign({}, plan, {
      id: plan.id, starts_on: plan.starts_on || day, state: plan.state || 'active'
    }));
    const boardPlanById = Object.fromEntries(boardPlans.map((plan) => [plan.id, plan]));
    const boardItemsByPlan = {};
    boardPlans.forEach((plan) => {
      boardItemsByPlan[plan.id] = (plan.items || []).map((item) => Object.assign({}, item, { task_plan_id: plan.id, active: true }));
    });
    const boardRecipients = new Map(boardPlans.map((plan) => [plan.id, (plan.recipients || []).map((row) => ({
      profile_id: row.profile_id, display_name: row.display_name, role: 'student'
    }))]));
    const photos = withPhotos && checkins.length ? await query(cloud.database.from('campus_checkin_photos').select('*').in('checkin_id', checkins.map((c) => c.id))) : [];
    const paths = photos.map((p) => p.thumb_path || p.path).filter(Boolean);
    const signed = paths.length ? await cloud.storage.createSignedUrlsFrom('campus-checkins', paths, 3600) : { data: [] };
    if (signed.error) throw signed.error;
    const urlByPath = new Map((signed.data || []).map((x) => [x.path, x.signedUrl]));
    const photoByCheckin = {};
    photos.forEach((p) => {
      (photoByCheckin[p.checkin_id] = photoByCheckin[p.checkin_id] || []).push({ ...p, url: urlByPath.get(p.thumb_path || p.path) || '' });
    });
    const profileById = Object.fromEntries(profiles.map((p) => [p.id, p]));
    const memberById = Object.fromEntries(members.map((m) => [m.profile_id, m]));
    const classById = Object.fromEntries(classes.map((c) => [c.id, c]));
    const planById = Object.fromEntries(plansShown.map((p) => [p.id, p]));
    const itemsByPlan = {};
    items.forEach((item) => (itemsByPlan[item.task_plan_id] = itemsByPlan[item.task_plan_id] || []).push(item));
    const checkinByKey = Object.fromEntries(checkins.map((c) => [`${c.task_item_id}:${c.profile_id}:${c.checkin_date}`, c]));
    return { team, day, members, directory, directoryCount, directoryError, classes, plans: plansShown, items, allItems, checkins, profiles, classMembers, photos, photoByCheckin, profileById, memberById, classById, planById, itemsByPlan, checkinByKey, boardPlans, boardPlanById, boardItemsByPlan, boardRecipients, rosterStudents };
  }
  async function recipientsForPlans(ctx, plans) {
    const students = ctx.members.filter((m) => m.role === 'student');
    const selectedPlans = plans.filter((plan) => plan.scope === 'selected_students');
    const recipientRows = selectedPlans.length
      ? await readByIds('campus_task_recipients', 'task_plan_id,profile_id', 'task_plan_id', selectedPlans.map((plan) => plan.id), null, [['task_plan_id'], ['profile_id']])
      : [];
    const explicit = new Map();
    recipientRows.forEach((row) => {
      const ids = explicit.get(row.task_plan_id) || new Set();
      ids.add(row.profile_id);
      explicit.set(row.task_plan_id, ids);
    });
    const activeClassMembers = new Map();
    ctx.classMembers.forEach((member) => {
      const ids = activeClassMembers.get(member.class_id) || new Set();
      ids.add(member.profile_id);
      activeClassMembers.set(member.class_id, ids);
    });
    return plans.map((plan) => {
      if (plan.scope === 'team') return { plan, recipients: students };
      const ids = plan.scope === 'class' ? activeClassMembers.get(plan.class_id) || new Set() : explicit.get(plan.id) || new Set();
      return { plan, recipients: students.filter((member) => ids.has(member.profile_id)) };
    });
  }
  async function recipientsForPlan(ctx, plan) {
    return (await recipientsForPlans(ctx, [plan]))[0].recipients;
  }
  async function effectiveAssignments(ctx, plans) {
    const out = [];
    for (const plan of plans) {
      const recipients = ctx.boardRecipients && ctx.boardRecipients.has(plan.id)
        ? ctx.boardRecipients.get(plan.id)
        : await recipientsForPlan(ctx, plan);
      out.push({ plan, recipients });
    }
    return out;
  }
  async function currentExpected(ctx) {
    const weekday = isoWeekday(ctx.day);
    const plans = (ctx.boardPlans || []).filter((p) => p.state === 'active' && p.starts_on <= ctx.day);
    const itemMap = ctx.boardItemsByPlan || ctx.itemsByPlan;
    let expected = 0, done = 0;
    const rows = [];
    const assignments = await effectiveAssignments(ctx, plans);
    for (const { plan, recipients } of assignments) {
      const its = itemMap[plan.id] || [];
      const selected = its.filter((item) => (item.weekdays || []).includes(weekday));
      const target = selected.length * recipients.length;
      let completed = 0;
      selected.forEach((item) => recipients.forEach((member) => { if (ctx.checkinByKey[`${item.id}:${member.profile_id}:${ctx.day}`]) completed += 1; }));
      expected += target; done += completed;
      rows.push({ plan, items: its, recipients, expected: target, done: completed, missing: Math.max(0, target - completed) });
    }
    return { expected, done, rows };
  }
  function pageHead(title, subtitle, actions) {
    return `<header class="page-head"><div><h1>${esc(title)}</h1>${subtitle ? `<p>${esc(subtitle)}</p>` : ''}</div><div class="page-actions">${actions || ''}</div></header>`;
  }
  function statsCards(items) {
    return `<div class="stats">${items.map((x) => `<div class="stat"><strong>${esc(x.value)}</strong><span>${esc(x.label)}</span></div>`).join('')}</div>`;
  }
  function progressBar(done, total) { return `<div class="bar" aria-label="${esc(pct(done, total))}"><i style="width:${total ? Math.min(100, done * 100 / total) : 0}%"></i></div>`; }
  function planScopeName(plan, ctx) {
    if (plan.scope === 'team') return '全团队';
    const c = ctx.classById[plan.class_id];
    return plan.scope === 'class' ? (c ? c.name : '班级') : (c ? c.name + ' · 指定学生' : '指定学生');
  }

  function renderPassword() {
    const who = state.profile ? state.profile.display_name : '账号';
    return `${pageHead('修改密码', `${who}${state.loginName ? ' · ' + state.loginName : ''}`)}<section class="card" style="max-width:520px"><form data-form="change-password">${passwordInput('current_password', '当前密码')}${passwordInput('new_password', '新密码')}${passwordInput('confirm_password', '再次确认新密码')}<div class="error">${esc(state.error)}</div><button class="btn btn-primary btn-block" type="submit" data-act="form-submit">保存新密码</button><p class="help" style="margin-top:10px">6 位以上。忘了密码就用「账号 + 学员邀请码」在登录页重设。</p></form></section>`;
  }

  // ---------- 批量建号 ----------
  function loadPinyin() {
    if (window.PINYIN_INITIALS && window.PINYIN_INITIALS.map) return Promise.resolve(true);
    if (!window.__pinyinLoading) {
      window.__pinyinLoading = new Promise((resolve) => {
        const s = document.createElement('script');
        s.src = 'vendor/pinyin-initials.js?v=1';
        s.onload = () => resolve(Boolean(window.PINYIN_INITIALS && window.PINYIN_INITIALS.map));
        s.onerror = () => resolve(false);
        document.head.appendChild(s);
      });
    }
    return window.__pinyinLoading;
  }
  // 常见多音姓氏按姓读，覆盖首字母表的默认读音（曾 céng → z 等）
  const SURNAME_INITIAL = {
    曾: 'z', 单: 's', 解: 'x', 仇: 'q', 区: 'o', 查: 'z', 朴: 'p', 乐: 'y', 覃: 'q', 翟: 'z',
    盖: 'g', 尉: 'y', 缪: 'm', 句: 'g', 员: 'y', 能: 'n', 阚: 'k', 都: 'd', 隗: 'w', 秘: 'b', 繁: 'p'
  };
  function initialsOf(name) {
    const table = window.PINYIN_INITIALS;
    const text = String(name || '');
    let out = '';
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (i === 0 && text.length > 1 && SURNAME_INITIAL[ch]) { out += SURNAME_INITIAL[ch]; continue; }
      const cp = ch.codePointAt(0);
      if (table && cp >= table.base && cp - table.base < table.map.length) {
        const letter = table.map[cp - table.base];
        if (letter !== '?') { out += letter; continue; }
      }
      if (/[a-zA-Z0-9]/.test(ch)) out += ch.toLowerCase();
    }
    return out;
  }
  function accountPrefix(name) {
    return initialsOf(name);
  }
  function pad3(n) { return String(n).padStart(3, '0'); }

  async function loadTeamOverview() {
    if (state.accountsTeams) return;
    const sequence = ++overviewSequence;
    const sessionAtStart = state.session;
    try {
      const teams = await rpc('campus_admin_team_overview');
      if (sequence !== overviewSequence || state.session !== sessionAtStart) return;
      state.accountsTeams = teams;
      state.accountsTeamError = '';
    } catch (error) {
      if (sequence !== overviewSequence || state.session !== sessionAtStart) return;
      state.accountsTeams = null;
      state.accountsTeamError = errText(error);
    }
  }
  function roleLabel(role) { return ({ student: '学生', teacher: '教师', team_leader: '团队负责人' })[role] || role; }

  async function renderDirectory() {
    if (!state.systemAdmin) throw new Error('not_system_admin');
    if (!state.directoryLoaded && !state.directoryBusy) {
      state.directoryBusy = true;
      try {
        state.directoryAllRows = await rpc('campus_admin_account_directory', { p_search: null, p_team_id: null, p_class_id: null });
        state.directoryRows = state.directoryAllRows;
        state.directoryLoaded = true;
      } finally {
        state.directoryBusy = false;
      }
    }
    const rows = (state.directoryRows || []).filter((r) => !state.directoryType || r.account_type === state.directoryType);
    const teams = state.teams || [];
    const classRows = [...new Map((state.directoryAllRows || rows).filter(r => r.class_id).map(r => [r.class_id, r.class_name])).entries()];
    const table = rows.map((r) => '<tr><td>' + esc(r.display_name) + '</td><td class="code">' + esc(r.login_name || '—') + '</td><td>' + esc(roleText(r.account_type)) + '</td><td>' + esc(r.team_name || '—') + (r.team_code ? ' · ' + esc(r.team_code) : '') + '</td><td>' + esc(r.class_name || '—') + '</td><td class="muted">不可读取</td><td><button class="btn btn-sm" data-act="directory-reset-password" data-profile="' + r.profile_id + '">重置密码</button></td></tr>').join('');
    const teamOptions = teams.map((t) => '<option value="' + t.id + '" ' + (state.directoryTeam === t.id ? 'selected' : '') + '>' + esc(t.name) + ' · ' + esc(t.team_code) + '</option>').join('');
    const classOptions = classRows.map(([id, name]) => '<option value="' + id + '" ' + (state.directoryClass === id ? 'selected' : '') + '>' + esc(name) + '</option>').join('');
    const typeOptions = [['', '全部角色'], ['student', '学生'], ['teacher', '教师'], ['team_leader', '团队负责人']]
      .map(([v, label]) => '<option value="' + v + '" ' + ((state.directoryType || '') === v ? 'selected' : '') + '>' + label + '</option>').join('');
    return pageHead('账号管理', '可按姓名、角色、校园团队和班级筛选', '<button class="btn" data-act="directory-export" ' + (rows.length ? '' : 'disabled') + '>导出 CSV</button><button class="btn" data-act="navigate" data-view="accounts">批量建号</button>') + '<section class="card"><form data-form="directory-search"><div class="search-grid"><input class="input" name="search" value="' + esc(state.directorySearch || '') + '" placeholder="姓名或账号"><select class="select" name="account_type" aria-label="按角色筛选">' + typeOptions + '</select><select class="select" name="team_id"><option value="">全部校园团队</option>' + teamOptions + '</select><select class="select" name="class_id"><option value="">全部班级</option>' + classOptions + '</select><button class="btn btn-primary" type="submit" data-act="form-submit">筛选</button></div></form><div class="notice notice-warn" style="margin-top:10px">密码只保存为不可逆哈希，管理员不能查看原密码；“重置密码”会生成一次性临时密码。导出的 CSV 不含密码。</div></section><section class="card"><div class="card-head"><h2>账号列表</h2><span class="pill">' + rows.length + ' 条</span></div><div class="table-wrap"><table class="table"><thead><tr><th>姓名</th><th>账号</th><th>角色</th><th>校园团队</th><th>班级</th><th>密码</th><th>操作</th></tr></thead><tbody>' + (table || '<tr><td colspan="7"><div class="empty">没有符合条件的账号。</div></td></tr>') + '</tbody></table></div></section>';
  }

  function renderAccounts() {
    const draft = state.accountsDraft || [];
    const role = state.accountsRole || 'student';
    const teams = state.accountsTeams || [];
    const needsTeam = role !== 'student';
    const pickable = teams.filter((t) => !t.hidden && (role !== 'team_leader' || !t.current_leader_count));
    const badge = (r) => {
      if (r.status === 'done') return '<span class="pill">已创建</span>';
      if (r.status === 'fail' || r.status === 'taken') return `<span class="pill pill-warn">${r.status === 'taken' ? '已占用' : '失败'}</span>`;
      if (r.status === 'ok') return '<span class="pill">可创建</span>';
      return '<span class="pill pill-muted">待检查</span>';
    };
    const overview = state.accountsTeamError ? `<div class="section-error" role="alert">团队总览读取失败：${esc(state.accountsTeamError)} <button class="btn btn-sm" data-act="accounts-retry">重试</button></div>` : teams.length ? `<details class="card accounts-overview" ${window.matchMedia('(min-width:851px)').matches ? 'open' : ''}><summary>全部校园团队<span class="pill pill-muted">${teams.length} 个</span></summary>
      <div class="table-wrap"><table class="table"><thead><tr><th>团队</th><th>代号</th><th>负责人</th><th class="right">学生</th><th class="right">教师</th><th>状态</th></tr></thead><tbody>
      ${teams.map((t) => `<tr><td data-label="团队">${esc(t.name)}</td><td data-label="代号" class="code">${esc(t.team_code)}</td><td data-label="负责人">${t.leader_names && t.leader_names.length ? esc(t.leader_names.join('、')) : '<span class="pill pill-warn">待指定负责人</span>'}</td><td data-label="学生" class="right">${t.student_count}</td><td data-label="教师" class="right">${t.teacher_count}</td><td data-label="状态">${t.hidden ? '已隐藏' : '在用'}</td></tr>`).join('')}
      </tbody></table></div></details>` : '';

    const roles = ['student', 'teacher', 'team_leader'].map((r) => `<button type="button" class="btn ${role === r ? 'btn-soft' : ''}" data-act="accounts-role" data-role="${r}" aria-pressed="${role === r}" ${state.accountsBusy ? 'disabled' : ''}>${roleLabel(r)}</button>`).join('');
    const teamCell = (r, i) => {
      if (!needsTeam) return '';
      const opts = pickable.map((t) => `<option value="${t.id}" ${r.teamId === t.id ? 'selected' : ''}>${esc(t.name)}（${esc(t.team_code)}）</option>`).join('');
      return `<td data-label="团队"><select class="select" aria-label="${esc(r.name)}的团队" data-act="accounts-team" data-idx="${i}" ${pickable.length && r.status !== 'done' && !state.accountsBusy ? '' : 'disabled'}><option value="">选择团队</option>${opts}</select></td>`;
    };
    const head = needsTeam ? '<tr><th>姓名</th><th>账号</th><th>团队</th><th>状态</th><th>说明</th><th>操作</th></tr>' : '<tr><th>姓名</th><th>账号</th><th>状态</th><th>说明</th><th>操作</th></tr>';
    const rows = draft.map((r, i) => `<tr><td data-label="姓名">${esc(r.name)}</td><td data-label="账号" class="code">${esc(r.login)}</td>${teamCell(r, i)}<td data-label="状态">${badge(r)}</td><td data-label="说明">${esc(r.note || '')}</td><td data-label="操作">${r.status !== 'done' ? `<button class="btn btn-sm btn-danger" data-act="accounts-remove" data-idx="${i}" ${state.accountsBusy ? 'disabled' : ''} aria-label="移除${esc(r.name)}的预览">移除</button>` : ''}</td></tr>`).join('');
    const emptySpan = needsTeam ? 6 : 5;
    const rule = role === 'student'
      ? '账号 = 姓名首字母 + 建号顺序三位数（第 7 个账号是 zs007）。'
      : role === 'teacher'
        ? '教师需逐行选择团队，建号当天可用。'
        : '负责人只能建在「目前没有负责人」的团队上，按现有规则次日 00:00 生效。';
    return `${pageHead('批量建号', '', '<button class="btn" data-act="accounts-export">导出 CSV</button>')}
      ${overview}
      <div class="grid-2 accounts-grid">
        <section class="card"><div class="card-head"><h2>姓名与角色</h2><span class="pill pill-muted">最多 50 人</span></div>
          <div class="accounts-roles" role="group" aria-label="建号角色">${roles}</div>
          <textarea class="textarea accounts-input" id="account-names" aria-label="姓名，一行一个" rows="5" placeholder="一行一个姓名&#10;张三&#10;李思远">${esc(state.accountsInput || '')}</textarea>
          <div class="accounts-controls"><button class="btn btn-primary btn-block" data-act="accounts-preview" ${state.accountsBusy ? 'disabled' : ''}>生成预览</button></div>
          ${rule ? `<p class="accounts-rule">${esc(rule)}${needsTeam && !pickable.length ? ' 当前没有可选团队。' : ''}</p>` : ''}
        </section>
        <section class="card accounts-preview"><div class="card-head"><h2>账号预览</h2><span class="pill pill-muted">${draft.length} 人 · ${roleLabel(role)}</span>${draft.some((r) => r.status !== 'done') ? `<button class="btn btn-sm" data-act="accounts-clear-preview" ${state.accountsBusy ? 'disabled' : ''}>清空预览</button>` : ''}</div>
          <div class="table-wrap"><table class="table"><thead>${head}</thead><tbody>${rows || `<tr><td colspan="${emptySpan}"><div class="empty">输入姓名后生成预览</div></td></tr>`}</tbody></table></div>
          ${draft.some((r) => r.status !== 'done') ? `<p class="accounts-rule">账号为姓名首字母 + 三位序号，初始密码 123456。</p><button class="btn btn-primary btn-block" style="margin-top:12px" data-act="accounts-create" ${!state.accountsBusy && (!needsTeam || pickable.length) ? '' : 'disabled'}>创建 ${draft.filter((r) => r.status !== 'done').length} 个账号</button>` : ''}
          ${state.accountsProgress ? `<p role="status" class="accounts-rule">${esc(state.accountsProgress)}</p>` : ''}
        </section>
      </div>`;
  }

  function renderMemberDirectory(ctx) {
    const rows = (ctx.directory || []).filter(x => x.role === 'student' || x.role === 'teacher' || x.role === 'team_leader');
    const body = rows.map((x) => '<div class="member-row"><span><strong>' + esc(x.display_name) + '</strong><small class="subtle"> · ' + esc(roleText(x.role)) + '</small></span></div>').join('');
    const contents = ctx.directoryError
      ? '<div class="inline-error">成员名单暂时无法读取。<button class="btn btn-sm" type="button" data-act="refresh">重试</button></div>'
      : '<details><summary class="btn btn-sm">查看成员</summary><div class="member-list">' + (body || '<div class="empty">暂时没有可见成员。</div>') + '</div></details>';
    return '<section class="card member-directory"><div class="card-head"><h2>' + esc(ctx.team.name) + ' · 团队动态</h2><span class="pill">' + (ctx.directoryError ? '—' : Number(ctx.directoryCount ?? rows.length) + ' 人') + '</span></div>' + contents + '</section>';
  }

  // 学生当天要打卡的任务只出现在「打卡」页；「团队动态」不再重复列任务。
  function renderStudentTasks(ctx) {
    const myPlans = (ctx.boardPlans || []).filter((p) => p.state === 'active' && p.starts_on <= ctx.day);
    const myItems = myPlans.flatMap((p) => (ctx.boardItemsByPlan[p.id] || [])).filter((it) => (it.weekdays || []).includes(isoWeekday(ctx.day)));
    const cards = myItems.map((item) => {
      const plan = ctx.boardPlanById[item.task_plan_id] || ctx.planById[item.task_plan_id];
      const done = ctx.checkinByKey[`${item.id}:${state.profile.id}:${ctx.day}`];
      const needPhoto = item.requires_photo !== false;
      const action = needPhoto
        ? `<button class="btn btn-sm btn-primary" data-act="open-checkin" data-item="${item.id}">上传图片</button>`
        : `<button class="btn btn-sm btn-primary" data-act="complete-checkin" data-item="${item.id}">完成</button>`;
      return `<div class="task-item-row"><div><strong>${esc(item.title)}</strong><div class="task-meta-lines"><span>${esc(plan && plan.title)} · ${esc(timeLabel(item.deadline_time))} 截止</span><span>周${(item.weekdays || []).map((n) => WEEK[n - 1]).join('、')}${needPhoto ? '' : ' · 无需图片'}</span></div></div>${done ? `<span class="pill ${done.state === 'late' ? 'pill-warn' : ''}">${done.state === 'late' ? '补交 ' + fmtDuration(done.late_seconds) : '已打卡'}</span>` : action}</div>`;
    }).join('');
    return `<section class="card"><div class="card-head"><h2>今日打卡任务</h2><span class="pill pill-muted">${myItems.length} 项</span></div>${myItems.length ? cards : '<div class="empty">今天没有需要打卡的任务。</div>'}</section>`;
  }

  // 团队/班级的全员完成情况：列出当天所有子任务，√ 表示已完成；按完成数、完成时间排序。
  function completionRows(ctx, opts) {
    const plans = (opts && opts.plans) || (ctx.boardPlans || []).filter((p) => p.state === 'active' && p.starts_on <= ctx.day);
    const items = plans.flatMap((p) => (ctx.boardItemsByPlan[p.id] || []))
      .filter((it) => (it.weekdays || []).includes(isoWeekday(ctx.day)));
    const roster = (opts && opts.people) || ((ctx.rosterStudents && ctx.rosterStudents.length)
      ? ctx.rosterStudents
      : ctx.members.filter((m) => m.role === 'student'));
    const seen = new Set();
    const people = roster.filter((m) => { if (seen.has(m.profile_id || m.id)) return false; seen.add(m.profile_id || m.id); return true; })
      .map((m) => {
        const id = m.profile_id || m.id;
        const name = (ctx.profileById && ctx.profileById[id] && ctx.profileById[id].display_name) || m.display_name || m.name || '学生';
        const marks = items.map((it) => ctx.checkinByKey[`${it.id}:${id}:${ctx.day}`] || null);
        const doneCount = marks.filter(Boolean).length;
        const times = marks.filter(Boolean).map((c) => Date.parse(c.submitted_at || 0)).filter((n) => Number.isFinite(n));
        return { id, name, marks, doneCount, earliest: times.length ? Math.min(...times) : Infinity };
      });
    people.sort((a, b) => b.doneCount - a.doneCount || a.earliest - b.earliest || a.name.localeCompare(b.name, 'zh-Hans-CN'));
    return { items, people };
  }

  function renderCompletionMatrix(ctx, opts = {}) {
    const { items, people } = opts.data || completionRows(ctx, opts);
    const title = opts.title || '全员完成情况';
    const head = items.map((it) => `<th class="matrix-col">${esc(it.title)}</th>`).join('');
    const body = people.map((p) => {
      const cells = p.marks.map((m) => `<td class="matrix-cell">${m ? '<span class="matrix-done" aria-label="已完成">√</span>' : '<span class="matrix-miss" aria-label="未完成">·</span>'}</td>`).join('');
      return `<tr><th class="matrix-name">${esc(p.name)}</th>${cells}</tr>`;
    }).join('');
    const exportRows = [['姓名', ...items.map((it) => it.title)], ...people.map((p) => [p.name, ...p.marks.map((m) => (m ? '√' : ''))])];
    // 纯文本优先给微信看：任务编号一行一个，下面每人一行「姓名 + 完成的勾」。
    const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
    const dispWidth = (t) => [...String(t)].reduce((n, ch) => n + (ch.codePointAt(0) > 255 ? 2 : 1), 0);
    const nameWidth = Math.max(2, ...people.map((p) => dispWidth(p.name)));
    const headLines = items.map((it, i) => (CIRCLED[i] || '(' + (i + 1) + ')') + it.title);
    const bodyLines = people.map((p) => p.name + ' '.repeat(Math.max(0, nameWidth - dispWidth(p.name))) + ' ' + p.marks.map((m) => (m ? '✔️' : '')).join(''));
    state.matrixExport = { rows: exportRows, text: [...headLines, ...bodyLines].join('\n'), day: ctx.day, title };
    if (!items.length) return `<section class="card"><div class="card-head"><h2>${esc(title)}</h2></div><div class="empty">今天没有需要打卡的任务。</div></section>`;
    return `<section class="card"><div class="card-head"><h2>${esc(title)}</h2><span class="pill pill-muted">${items.length} 项 · ${people.length} 人</span><button class="btn btn-sm btn-primary" data-act="copy-matrix">复制文本</button><button class="btn btn-sm" data-act="export-matrix">导出文件</button></div><div class="table-wrap matrix-wrap"><table class="table matrix-table"><thead><tr><th class="matrix-name">姓名</th>${head}</tr></thead><tbody>${body || '<tr><td colspan="' + (items.length + 1) + '"><div class="empty">这里还没有学生。</div></td></tr>'}</tbody></table></div>${state.matrixText ? `<div class="notice" style="margin-top:10px"><div class="card-head" style="margin-bottom:6px"><strong>复制下面的文本</strong><button class="btn btn-sm" data-act="close-matrix-text">关闭</button></div><textarea class="textarea" readonly rows="${Math.min(12, people.length + 1)}" data-matrix-text>${esc(state.matrixText)}</textarea></div>` : ''}</section>`;
  }

  async function renderDashboard() {
    const role = state.profile && state.profile.account_type;
    if (state.systemAdmin && !state.profile) return `<div class="card"><h2>系统管理员</h2><p class="help">管理员账号可管理三类邀请码和校园团队。</p><button class="btn btn-primary" data-act="navigate" data-view="invites">打开邀请码管理</button></div>`;
    if (role === 'team_leader' && !state.team) return `${pageHead('校园团队负责人', '')}<div class="card"><form data-form="create-team">${input('team_name', '校园团队名称', '', { required: true, max: 80, placeholder: '例如：海棠校园团队' })}${primaryButton('创建校园团队', 'create-team')}</form></div>`;
    const empty = selectTeamBanner(role === 'student' ? '校园团队打卡' : '校园团队总览', '查看任务进度、成员完成情况和图片打卡');
    if (empty) return empty;
    const ctx = await teamContext();
    if (!ctx) return `<div class="card"><div class="empty">当前没有可查看的校园团队。</div></div>`;
    const progress = await currentExpected(ctx);
    const students = (ctx.rosterStudents && ctx.rosterStudents.length) ? ctx.rosterStudents : ctx.members.filter((m) => m.role === 'student');
    if (role === 'student') {
      // 「今日未完成人数」按人算：当天任务没全部完成的人数，而不是「没打卡的人数」。
      const data = completionRows(ctx);
      const need = data.items.length;
      const incomplete = data.people.filter((p) => p.doneCount < need).length;
      return `${pageHead(ctx.team.name, `${ctx.day}`, `<button class="btn" data-act="navigate" data-view="join">班级动态</button>`)}${statsCards([{ value: data.people.length, label: '团队学员人数' }, { value: `${progress.done} / ${progress.expected}`, label: '今日任务' }, { value: pct(progress.done, progress.expected), label: '团队完成率' }, { value: incomplete, label: '今日未完成人数' }])}${renderCompletionMatrix(ctx, { data })}`;
    }
    const roleLabel = role === 'teacher' ? '老师' : '校园团队负责人';
    const planRows = progress.rows.map((r) => `<tr><td><strong>${esc(r.plan.title)}</strong><div class="subtle">${(r.items || []).length} 项子打卡</div></td><td>${esc(planScopeName(r.plan, ctx))}</td><td>${r.expected}</td><td>${r.done}</td><td>${r.missing}</td><td>${progressBar(r.done, r.expected)}</td><td><button class="btn btn-sm" data-act="navigate" data-view="reports">查看统计</button></td></tr>`).join('');
    const missingRows = await missingToday(ctx, 6);
    const matrixData = completionRows(ctx);
    const incomplete = matrixData.people.filter((p) => p.doneCount < matrixData.items.length).length;
    return `${pageHead(ctx.team.name, `${ctx.day}`, `<button class="btn" data-act="export-missing">导出未打卡名单</button><button class="btn btn-primary" data-act="navigate" data-view="tasks">布置任务</button>`)}${statsCards([{ value: matrixData.people.length, label: '团队学员人数' }, { value: `${progress.done} / ${progress.expected}`, label: '今日任务' }, { value: pct(progress.done, progress.expected), label: '团队完成率' }, { value: incomplete, label: '今日未完成人数' }])}${renderCompletionMatrix(ctx, { data: matrixData })}<section class="card" style="margin-top:12px"><div class="card-head"><h2>各模块任务进度</h2><div class="filters"><label class="subtle" for="dashboard-date">统计日期</label><input class="input" id="dashboard-date" type="date" value="${esc(ctx.day)}" data-act="filter-date"></div></div><div class="table-wrap"><table class="table"><thead><tr><th>任务模块</th><th>布置范围</th><th>应完成</th><th>已完成</th><th>待完成</th><th>完成率</th><th>操作</th></tr></thead><tbody>${planRows || '<tr><td colspan="7"><div class="empty">目前没有生效中的任务。可从“布置任务”创建。</div></td></tr>'}</tbody></table></div></section><div class="grid-2" style="margin-top:12px"><section class="card"><div class="card-head"><h2>未打卡成员</h2><button class="btn btn-sm" data-act="export-missing">导出 CSV</button></div>${missingRows}</section><section class="card"><div class="card-head"><h2>团队代号</h2><button class="btn btn-sm" data-act="copy" data-copy="${esc(ctx.team.team_code)}">复制</button></div><div class="code">${esc(ctx.team.team_code)}</div></section></div>${role === 'team_leader' ? renderMemberDirectory(ctx) : ''}`;
  }
  async function missingToday(ctx, limit) {
    const weekday = isoWeekday(ctx.day), missing = [];
    const plans = (ctx.boardPlans || []).filter((p) => p.state === 'active' && p.starts_on <= ctx.day);
    for (const plan of plans) {
      const items = (ctx.boardItemsByPlan[plan.id] || []).filter((i) => (i.weekdays || []).includes(weekday));
      const recipients = ctx.boardRecipients && ctx.boardRecipients.has(plan.id)
        ? ctx.boardRecipients.get(plan.id)
        : await recipientsForPlan(ctx, plan);
      for (const member of recipients) {
        const outstanding = items.filter((i) => !ctx.checkinByKey[`${i.id}:${member.profile_id}:${ctx.day}`]);
        if (outstanding.length) missing.push({ member, plan, items: outstanding });
      }
    }
    if (!missing.length) return '<div class="empty">今天的打卡任务都已完成。</div>';
    return missing.slice(0, limit || 30).map((x) => {
      const profile = ctx.profileById[x.member.profile_id];
      const classMember = ctx.classMembers.find((cm) => cm.profile_id === x.member.profile_id);
      const cl = classMember && ctx.classById[classMember.class_id];
      return `<div class="member-row"><span><strong>${esc(profile ? profile.display_name : x.member.display_name || '学生')}</strong><small class="subtle"> · ${esc(cl ? cl.name : '未分班')}</small></span><span class="pill pill-muted">${esc(x.items.map((i) => i.title).join('、'))}</span></div>`;
    }).join('') + (missing.length > (limit || 30) ? `<p class="help">还有 ${missing.length - (limit || 30)} 条，使用导出查看完整名单。</p>` : '');
  }
  function renderRecentCheckins(ctx, max, emptyLabel) {
    const recents = ctx.checkins.filter((c) => ctx.photoByCheckin[c.id] && ctx.photoByCheckin[c.id].length).slice(0, max || 12);
    if (!recents.length) return `<div class="empty">${esc(emptyLabel || '还没有图片打卡')}</div>`;
    return `<div class="photo-grid">${recents.flatMap((c) => (ctx.photoByCheckin[c.id] || []).slice(0, 1).map((p) => {
      const profile = ctx.profileById[c.profile_id];
      return `<figure class="photo-card"><img loading="lazy" src="${esc(p.url)}" alt="${esc(profile ? profile.display_name : '成员')} 的打卡图片"><figcaption>${esc(profile ? profile.display_name : '成员')} · ${esc(c.task_title)} · ${c.state === 'late' ? '补交 ' + fmtDuration(c.late_seconds) : '按时'}</figcaption></figure>`;
    })).join('')}</div>`;
  }

  async function renderJoin() {
    const role = state.profile && state.profile.account_type;
    if (role !== 'student') return `${pageHead('我的校园团队', '')}<div class="card"><div class="empty">${role === 'teacher' ? '如需加入更多团队，请联系管理员获取该团队的教师邀请码。' : '当前账号不需要通过团队代号加入。'}${role === 'teacher' ? `<form data-form="join-teacher" style="margin:14px auto;max-width:440px"><input class="input" name="invite_code" required placeholder="输入教师邀请码"><button class="btn btn-primary" type="submit" data-act="form-submit">加入团队</button></form>` : ''}</div></div>`;
    const active = state.team ? '已加入 ' + state.team.name : '尚未加入校园团队';
    if (!state.team) {
      const teamResult = state.searchTeam ? `<div class="member-row"><span><strong>${esc(state.searchTeam.team_name)}</strong><small class="subtle">代号 ${esc(state.searchTeam.team_code)}</small></span><button class="btn btn-sm btn-primary" data-act="join-team" data-code="${esc(state.searchTeam.team_code)}">加入团队</button></div>` : '';
      const classResult = state.searchClass ? `<div class="member-row"><span><strong>${esc(state.searchClass.class_name)}</strong><small class="subtle">班级代号 ${esc(state.searchClass.class_code)}</small></span><button class="btn btn-sm btn-primary" data-act="join-class" data-code="${esc(state.searchClass.class_code)}">加入班级</button></div>` : '';
      return `${pageHead('班级动态', active)}<div class="grid-2"><section class="card"><div class="card-head"><h2>搜索校园团队代号</h2></div><form data-form="search-team" class="btn-row"><input class="input" name="code" required maxlength="32" placeholder="输入3位团队代号"><button class="btn btn-primary" type="submit" data-act="form-submit">搜索</button></form>${teamResult}</section><section class="card"><div class="card-head"><h2>按班级代号搜索</h2></div><form data-form="search-class" class="btn-row"><input class="input" name="code" required maxlength="32" placeholder="输入班级代号"><button class="btn btn-primary" type="submit" data-act="form-submit">搜索</button></form>${classResult}</section></div>`;
    }
    const ctx = await teamContext();
    const mine = (ctx.classMembers || []).filter((m) => m.profile_id === state.profile.id && m.active !== false);
    if (!mine.length) {
      const classResult = state.searchClass ? `<div class="member-row"><span><strong>${esc(state.searchClass.class_name)}</strong><small class="subtle">班级代号 ${esc(state.searchClass.class_code)}</small></span><button class="btn btn-sm btn-primary" data-act="join-class" data-code="${esc(state.searchClass.class_code)}">加入班级</button></div>` : '';
      return `${pageHead('班级动态', active)}<section class="card"><div class="card-head"><h2>按班级代号搜索</h2></div><form data-form="search-class" class="btn-row"><input class="input" name="code" required maxlength="32" placeholder="输入班级代号"><button class="btn btn-primary" type="submit" data-act="form-submit">搜索</button></form>${classResult}</section>`;
    }
    const classId = mine[0].class_id;
    const klass = ctx.classById[classId];
    const peers = (ctx.classMembers || []).filter((m) => m.class_id === classId && m.active !== false);
    const plans = (ctx.boardPlans || []).filter((p) => p.state === 'active' && p.starts_on <= ctx.day
      && (p.scope === 'team' || (p.scope === 'class' && p.class_id === classId)));
    const data = completionRows(ctx, { plans, people: peers });
    const total = data.items.length * data.people.length;
    const done = data.people.reduce((n, p) => n + p.doneCount, 0);
    return `${pageHead(klass ? klass.name : '班级动态', `${ctx.team.name} · ${ctx.day}`, `<button class="btn" data-act="navigate" data-view="dashboard">团队动态</button>`)}${statsCards([{ value: data.people.length, label: '班级人数' }, { value: `${done} / ${total}`, label: '今日任务' }, { value: pct(done, total), label: '班级完成率' }, { value: data.people.filter((p) => p.doneCount < data.items.length).length, label: '今日未完成人数' }])}${renderCompletionMatrix(ctx, { plans, people: peers, title: (klass ? klass.name : '班级') + ' · 全员完成情况' })}`;
  }
  async function renderPhotos() {
    if (!state.team) return selectTeamBanner('团队图片', '查看团队成员公开的图片打卡');
    const ctx = await teamContext();
    return `${pageHead('打卡', `${ctx.team.name}`)}${renderStudentTasks(ctx)}`;
  }

  function adminTypeText(type) {
    return ({ student: '学生', teacher: '老师', team_leader: '校园团队负责人' })[type] || '未登记校园身份';
  }
  function adminClearPendingDom() {
    state.adminLookup = null;
    const panel = document.getElementById('admin-confirm');
    if (panel) panel.hidden = true;
  }
  function adminMembershipText(row) {
    const status = row.status === 'pending' ? '待生效' : '当前';
    const teamName = row.team_name || row.team_id;
    return `${teamName} · ${adminTypeText(row.role)} · ${status}`;
  }
  function adminConfirmCard() {
    const p = state.adminLookup;
    if (!p) return '';
    const a = p.lookup || {};
    const effect = a.effect || {};
    const effective = effect.mode === 'next_day'
      ? `上海时间 ${dateLabel(effect.effective_on)} 00:00 生效`
      : '确认后立即生效';
    const name = p.mode === 'create' ? p.name : p.teamName;
    const code = p.mode === 'create' ? '创建后自动生成 3 位数字代号' : (p.teamCode || '');
    const changes = Array.isArray(a.changes) ? a.changes : [];
    const memberships = Array.isArray(a.memberships) ? a.memberships : [];
    const oldRelation = a.current_type === 'student' || a.current_type === 'teacher';
    return `<section class="card admin-confirm" id="admin-confirm"><div class="card-head"><h2>${p.mode === 'create' ? '确认新建团队并授权' : '确认负责人授权'}</h2><span class="pill">尚未写入</span></div><div class="admin-summary"><div><span class="subtle">校园团队</span><strong>${esc(name)}</strong></div><div><span class="subtle">团队代号</span><strong>${esc(code)}</strong></div><div><span class="subtle">负责人账号</span><strong>${esc(a.display_name || '')} · ${esc(a.email || '')}</strong></div><div><span class="subtle">当前身份</span><strong>${esc(adminTypeText(a.current_type))}</strong></div><div><span class="subtle">授权范围</span><strong>管理该团队的任务、班级、成员与统计</strong></div><div><span class="subtle">生效时间</span><strong>${esc(effective)}</strong></div></div><div class="subtle" style="margin-top:8px">账号、关系或团队资料变化后需重新核对</div>${memberships.length ? `<div class="notice" style="margin-top:10px"><strong>现有校园关系</strong>${memberships.map((m) => `<div>${esc(adminMembershipText(m))}</div>`).join('')}${a.active_class_count ? `<div>当前班级关系：${Number(a.active_class_count)} 条</div>` : ''}</div>` : ''}${oldRelation ? `<div class="notice notice-warn" style="margin-top:10px">原团队和班级关系将在 ${esc(dateLabel(effect.effective_on))} 00:00 关闭；今天仍按原身份使用，过去的打卡与统计保留。新团队的管理权限从生效时间开始。</div>` : ''}<div class="notice" style="margin-top:10px">${changes.map((x) => `<div>· ${esc(x)}</div>`).join('')}</div>${state.adminGrantError ? `<p class="inline-error">${esc(state.adminGrantError)}</p>` : ''}<div class="admin-actions"><button class="btn btn-primary" type="button" data-act="admin-confirm-grant">${p.mode === 'create' ? '确认新建并授权' : '确认授权'}</button><button class="btn" type="button" data-act="admin-cancel-grant">取消</button></div></section>`;
  }
  async function renderTeams() {
    const role = state.profile && state.profile.account_type;
    if (state.systemAdmin) {
      const adminTeamList = await rpc('campus_admin_teams');
      const teams = Array.isArray(adminTeamList) ? adminTeamList : [];
      const activeTeams = teams.filter((t) => !t.hidden);
      const leaderIds = new Set();
      teams.forEach((t) => (t.leaders || []).forEach((l) => leaderIds.add(l.profile_id)));
      if (state.adminTeamId && !activeTeams.some((t) => t.id === state.adminTeamId)) state.adminTeamId = '';
      const options = activeTeams.map((t) => `<option value="${t.id}" ${state.adminTeamId === t.id ? 'selected' : ''}>${esc(t.name)} · ${esc(t.team_code)}</option>`).join('');
      const teamRows = teams.map((team) => {
        const leaders = (team.leaders || []).map((l) => `<div class="admin-leader"><strong>${esc(l.display_name)}</strong>${l.pending ? '<span class="pill pill-warn">次日生效</span>' : '<span class="pill">负责人</span>'}</div>`).join('');
        const status = team.hidden ? '<span class="pill pill-muted">已隐藏</span>' : '<span class="pill">在用</span>';
        const leaderState = team.leader_count ? `<span class="pill">${Number(team.leader_count)} 位负责人</span>` : '<span class="pill pill-warn">待指定负责人</span>';
        const visibility = team.student_staff_visible ? '学生可见老师/负责人' : '学生默认只见学生';
        return `<article class="admin-team-card"><div class="admin-team-head"><div><strong>${esc(team.name)}</strong><div class="subtle">${esc(team.team_code)}</div></div><div class="btn-row">${status}${leaderState}</div></div><div class="admin-team-leaders">${leaders || '<span class="subtle">尚未授权负责人</span>'}</div><div class="notice">成员可见范围：${visibility}</div><div class="btn-row">${team.hidden ? '' : `<button class="btn btn-sm" data-act="admin-grant-team" data-team="${team.id}">授权负责人</button><button class="btn btn-sm" data-act="admin-member-visibility" data-team="${team.id}" data-visible="${team.student_staff_visible ? '0' : '1'}">${team.student_staff_visible ? '隐藏老师/负责人' : '允许学生查看老师/负责人'}</button>`}<button class="btn btn-sm" data-act="view-team-report" data-team="${team.id}">查看统计</button></div></article>`;
      }).join('');
      const grantDisabled = activeTeams.length ? '' : 'disabled';
      return `${pageHead('校园团队管理', '')}${statsCards([{ value: activeTeams.length, label: '在用团队' }, { value: teams.filter((t) => !t.hidden && !t.leader_count).length, label: '待指定负责人' }, { value: leaderIds.size, label: '负责人账号' }, { value: teams.filter((t) => t.hidden).length, label: '隐藏团队' }])}<div class="admin-grid"><section class="card admin-card" id="admin-create-team"><div class="card-head"><h2>新建校园团队</h2><span class="pill">管理员创建</span></div><form data-form="admin-create-team">${input('admin_team_name', '校园团队名称', state.adminTeamName, { required: true, max: 80 })}${input('admin_first_leader', '负责人账号', state.adminFirstLeader, {})}<div class="error">${esc(state.adminCreateError)}</div><button class="btn btn-primary btn-block" type="submit" data-act="form-submit">创建校园团队</button></form></section><section class="card admin-card" id="admin-authorize-leader"><div class="card-head"><h2>授权团队负责人</h2><span class="pill">所选团队</span></div><form data-form="admin-lookup-leader"><div class="field"><label for="admin_grant_team">校园团队</label><select class="select" id="admin_grant_team" name="team_id" data-act="admin-team-select" ${grantDisabled}><option value="">${activeTeams.length ? '选择校园团队' : '请先新建校园团队'}</option>${options}</select></div>${input('admin_leader_account', '账号', state.adminLeaderEmail, {})}<div class="error">${esc(state.adminGrantError)}</div><button class="btn btn-primary btn-block" type="submit" data-act="form-submit" ${grantDisabled}>授权</button></form></section></div>${adminConfirmCard()}<section class="card" id="admin-team-list"><div class="card-head"><h2>校园团队与负责人</h2><span class="pill">${teams.length} 个团队</span></div><div class="admin-team-grid">${teamRows || '<div class="empty">还没有校园团队。可以先新建团队，之后再授权负责人。</div>'}</div></section>`;
    }
    if (role === 'team_leader' && !state.team) return `${pageHead('创建校园团队', '每名负责人同时只能管理一个在用团队')}<section class="card"><form data-form="create-team">${input('team_name', '校园团队名称', '', { required: true, max: 80, placeholder: '例如：海棠校园团队' })}${primaryButton('创建校园团队', 'create-team', 'btn-block')}</form></section>`;
    const title = role === 'teacher' ? '校园团队' : '团队设置';
    const ctx = state.team ? await teamContext() : null;
    const memberships = state.memberships.map((m) => {
      const team = state.teams.find((t) => t.id === m.team_id);
      return team ? `<div class="member-row"><span><strong>${esc(team.name)}</strong><small class="subtle">${esc(team.team_code)} · ${esc(roleText(m.role))}</small></span>${state.team && team.id === state.team.id ? '<span class="pill">当前团队</span>' : `<button class="btn btn-sm" data-act="choose-team" data-team="${team.id}">切换到此团队</button>`}</div>` : '';
    }).join('');
    const codeBlock = ctx ? `<section class="card"><div class="card-head"><h2>校园团队代号</h2><button class="btn btn-sm" data-act="copy" data-copy="${esc(ctx.team.team_code)}">复制</button></div><div class="code">${esc(ctx.team.team_code)}</div></section>` : '';
    const hideBlock = role === 'team_leader' && ctx ? `<section class="card"><div class="card-head"><h2>删除校园团队</h2><span class="pill pill-warn">保留历史记录</span></div><p class="help">删除后，团队会停止接受打卡并从常规页面移除；原任务、照片和统计会保留。</p><button class="btn btn-danger" data-act="hide-team" data-team="${ctx.team.id}">删除校园团队</button></section>` : '';
    return `${pageHead(title, role === 'teacher' ? '' : '')}<section class="card"><div class="card-head"><h2>已绑定的团队</h2>${role === 'team_leader' && !ctx ? '' : ''}</div>${memberships || '<div class="empty">还没有绑定团队。</div>'}</section>${codeBlock}${hideBlock}`;
  }

  async function renderClasses() {
    const empty = selectTeamBanner('班级打卡', '查看班级进度、成员及图片提交');
    if (empty) return empty;
    const ctx = await teamContext();
    const classRoster = (ctx.rosterStudents || []).filter((m) => m.class_id);
    const membersByClass = {};
    classRoster.forEach((m) => (membersByClass[m.class_id] = (membersByClass[m.class_id] || 0) + 1));
    const classOptions = ctx.classes.map((c) => `<option value="${c.id}" ${state.selectedClass === c.id ? 'selected' : ''}>${esc(c.name)} · ${esc(c.class_code)}</option>`).join('');
    const selected = ctx.classes.find((c) => c.id === state.selectedClass) || ctx.classes[0];
    const classRows = ctx.classes.map((c) => `<tr><td><strong>${esc(c.name)}</strong></td><td><span class="code">${esc(c.class_code)}</span></td><td>${membersByClass[c.id] || 0}</td><td><button class="btn btn-sm" data-act="copy" data-copy="${esc(c.class_code)}">复制</button></td></tr>`).join('');
    if (!selected) return `${pageHead('班级打卡', `${ctx.team.name}`)}<section class="card"><div class="empty">当前团队还没有班级。${state.profile.account_type === 'teacher' ? '可以先创建班级。' : '请让老师创建班级。'}</div></section>${state.profile.account_type === 'teacher' ? classCreateForm(ctx.team.id) : ''}`;
    const currentPlans = (ctx.boardPlans || []).filter((plan) => plan.state === 'active' && plan.starts_on <= ctx.day);
    const currentAssignments = await effectiveAssignments(ctx, currentPlans);
    const classRowsMembers = classRoster.filter((m) => m.class_id === selected.id).map((m) => {
      const p = ctx.profileById[m.profile_id];
      const assigned = currentAssignments.filter(({ recipients }) => recipients.some((recipient) => recipient.profile_id === m.profile_id)).map(({ plan }) => plan);
      const done = assigned.reduce((n, plan) => n + (ctx.boardItemsByPlan[plan.id] || []).filter((i) => (i.weekdays || []).includes(isoWeekday(ctx.day)) && ctx.checkinByKey[`${i.id}:${m.profile_id}:${ctx.day}`]).length, 0);
      const expected = assigned.reduce((n, plan) => n + (ctx.boardItemsByPlan[plan.id] || []).filter((i) => (i.weekdays || []).includes(isoWeekday(ctx.day))).length, 0);
      return `<tr><td><strong>${esc(p ? p.display_name : m.display_name || '学生')}</strong></td><td>${expected ? `${done} / ${expected}` : '—'}</td><td><button class="btn btn-sm" data-act="view-student-checkins" data-profile="${m.profile_id}">查看</button></td></tr>`;
    }).join('');
    const classProfileIds = new Set(classRoster.filter((m) => m.class_id === selected.id).map((m) => m.profile_id));
    const dayProgress = ctx.checkins.filter((c) => c.checkin_date === ctx.day && classProfileIds.has(c.profile_id));
    return `${pageHead('班级打卡', `${ctx.team.name}`, `<button class="btn btn-primary" data-act="navigate" data-view="tasks">布置班级任务</button>`)}<div class="filters"><label class="subtle" for="class-select">班级</label><select id="class-select" class="select" data-act="select-class">${classOptions}</select><input class="input" type="date" value="${esc(ctx.day)}" data-act="filter-date"></div>${statsCards([{ value: membersByClass[selected.id] || 0, label: '班级学生' }, { value: dayProgress.length, label: '今日打卡项' }, { value: ctx.classes.length, label: '团队班级数' }, { value: selected.class_code, label: '班级代号' }])}<section class="card"><div class="card-head"><h2>学生打卡明细</h2></div><div class="table-wrap"><table class="table class-checkin-table"><thead><tr><th>学生</th><th>今日完成</th><th>操作</th></tr></thead><tbody>${classRowsMembers || '<tr><td colspan="3"><div class="empty">班级中还没有学生。</div></td></tr>'}</tbody></table></div></section><section class="card"><div class="card-head"><h2>班级管理</h2><span class="pill">${ctx.classes.length} 个班级</span></div><div class="table-wrap"><table class="table"><thead><tr><th>班级</th><th>班级代号</th><th>人数</th><th>操作</th></tr></thead><tbody>${classRows}</tbody></table></div></section>${state.profile.account_type === 'teacher' ? classCreateForm(ctx.team.id) : ''}`;
  }
  function classCreateForm(teamId) {
    return `<section class="card"><div class="card-head"><h2>创建班级</h2></div><form data-form="create-class" class="btn-row"><input type="hidden" name="team_id" value="${teamId}"><input class="input" name="class_name" required maxlength="80" placeholder="输入班级名称"><button class="btn btn-primary" type="submit" data-act="form-submit">创建</button></form></section>`;
  }

  async function renderTasks() {
    const role = state.profile && state.profile.account_type;
    if (role === 'student') return `${pageHead('我的任务', '')}<button class="btn btn-primary" data-act="navigate" data-view="dashboard">返回团队打卡</button>`;
    if (!state.team) return selectTeamBanner('任务管理', '创建并编辑团队、班级或指定学生任务');
    const ctx = await teamContext();
    if (state.editPlan) {
      const plan = state.editPlan.id ? ctx.plans.find((p) => p.id === state.editPlan.id) : null;
      const items = plan ? (ctx.itemsByPlan[plan.id] || []) : [{ title: '', deadline_time: '23:59', weekdays: [1,2,3,4,5,6,7] }];
      const classId = state.planClassId || (plan && plan.class_id) || '';
      const selectedStudentIds = plan && plan.scope === 'selected_students'
        ? new Set((await readAll(() => cloud.database.from('campus_task_recipients').select('profile_id').eq('task_plan_id', plan.id).order('profile_id'))).map((row) => row.profile_id))
        : new Set();
      const classes = ctx.classes.map((c) => `<option value="${c.id}" ${classId === c.id ? 'selected' : ''}>${esc(c.name)} (${esc(c.class_code)})</option>`).join('');
      const students = ctx.members.filter((m) => m.role === 'student').map((m) => {
        const p = ctx.profileById[m.profile_id];
        const clm = ctx.classMembers.find((cm) => cm.profile_id === m.profile_id);
        const cl = clm && ctx.classById[clm.class_id];
        const hidden = classId && (!clm || clm.class_id !== classId);
        return `<label data-plan-student data-class-id="${esc(clm ? clm.class_id : '')}" ${hidden ? 'hidden' : ''}><input type="checkbox" name="student_ids" value="${m.profile_id}" ${selectedStudentIds.has(m.profile_id) ? 'checked' : ''}> ${esc(p ? p.display_name : '学生')} <span class="subtle">${esc(cl ? cl.name : '未分班')}</span></label>`;
      }).join('');
      const leaderOnly = role === 'team_leader';
      return `${pageHead(plan ? '编辑任务' : '布置打卡任务', `${ctx.team.name} · ${leaderOnly ? '负责人只能布置本团队任务' : '支持模块和单项任务'}`, '<button class="btn" data-act="cancel-task-edit">返回任务列表</button>')}${taskEditHint(plan)}<form data-form="task-plan" data-plan="${plan ? plan.id : ''}"><section class="card"><div class="form-grid">${input('plan_title', '任务名称', plan ? plan.title : '', { required: true, max: 120, placeholder: '例如：助教拉练' })}<div class="field"><label for="plan_scope">布置对象</label><select id="plan_scope" name="scope" class="select" data-act="scope-change"><option value="team" selected>${leaderOnly ? '本校园团队' : '全校园团队'}</option>${leaderOnly ? '' : `<option value="class" ${plan && plan.scope === 'class' ? 'selected' : ''}>一个班级</option><option value="selected_students" ${plan && plan.scope === 'selected_students' ? 'selected' : ''}>班级中的指定学生</option>`}</select></div><div class="field scope-class ${leaderOnly || !plan || plan.scope === 'team' ? 'hidden' : ''}"><label for="class_id">班级</label><select class="select" id="class_id" name="class_id" data-act="plan-class" ${leaderOnly ? '' : (plan && plan.scope !== 'team' ? 'required' : '')}><option value="">选择班级</option>${classes}</select></div><div class="field"><label for="starts_on">开始日期</label><input class="input" id="starts_on" name="starts_on" type="date" required value="${esc(plan ? plan.starts_on : today())}"></div><div class="field full scope-students hidden"><label>选择学生</label><div class="student-checks">${students || '<span class="help">团队中还没有学生。</span>'}</div></div></div></section><section class="card"><div class="card-head"><h2>子打卡项目</h2><button class="btn btn-sm btn-soft" type="button" data-act="add-task-item">＋ 添加子打卡</button></div><div id="task-items">${items.map((it, i) => taskItemEditor(it, i)).join('')}</div><p class="help">每项分别设置截止时间和每周打卡日。图片打卡截止后 24 小时内可以补交。</p></section><div class="btn-row" style="margin-top:12px">${primaryButton(plan ? '保存修改' : '发布任务', 'save-task-plan')}<button class="btn" type="button" data-act="cancel-task-edit">取消</button></div></form>`;
    }
    const rows = ctx.plans.map((plan) => {
      const items = ctx.itemsByPlan[plan.id] || [];
      const effective = ctx.boardPlanById[plan.id];
      const pending = effective && effective.pending_from ? effective.pending_from : '';
      const label = ({ active: '進行中', withdrawn: '已撤回', ended: '已结束', hidden: '已删除（隐藏）' })[plan.state] || plan.state;
      return `<article class="task-card"><div class="card-head"><div><h3>${esc(plan.title)}</h3><div class="task-meta">${esc(planScopeName(plan, ctx))} · ${items.length} 项 · 开始 ${dateLabel(plan.starts_on)}</div></div><span class="pill ${plan.state === 'active' ? '' : 'pill-muted'}">${esc(label.replace('進', '进'))}</span>${pending ? `<span class="pill pill-warn">待生效 ${esc(dateLabel(pending))}</span>` : ''}</div>${pending ? `<div class="notice" style="margin-bottom:9px">今天及之前仍按「${esc(effective.title || plan.title)}」的规则；本次修改自 ${esc(dateLabel(pending))} 00:00 起统计和打卡。</div>` : ''}${items.map((it) => `<div class="task-item-row"><span>${esc(it.title)}</span><span class="task-meta">${esc(timeLabel(it.deadline_time))} 截止 · 周${(it.weekdays || []).map((d) => WEEK[d - 1]).join('、')}</span></div>`).join('')}<div class="btn-row" style="margin-top:9px">${plan.state === 'active' ? `<button class="btn btn-sm" data-act="edit-plan" data-plan="${plan.id}">编辑</button><button class="btn btn-sm" data-act="task-action" data-action="withdraw" data-plan="${plan.id}">撤回</button><button class="btn btn-sm" data-act="task-action" data-action="end" data-plan="${plan.id}">结束</button><button class="btn btn-sm btn-danger" data-act="task-action" data-action="delete" data-plan="${plan.id}">删除（隐藏）</button>` : ''}</div></article>`;
    }).join('');
    return `${pageHead('任务管理', `${ctx.team.name}`, `${role === 'teacher' ? '<button class="btn" data-act="navigate" data-view="teams">校园团队</button>' : ''}<button class="btn btn-primary" data-act="new-plan">＋ 布置任务</button>`)}<section class="card"><div class="card-head"><h2>已布置任务</h2><span class="pill">${ctx.plans.length} 个任务模块</span></div>${rows || '<div class="empty">还没有任务计划。布置任务后，学生会在团队页面看到需要打卡的项目。</div>'}</section>`;
  }
  function taskItemEditor(item, index) {
    const days = (item.weekdays || []).map(Number);
    const needPhoto = item.requires_photo !== false;
    return `<div class="form-item" data-task-item data-item-id="${esc(item.id || '')}"><div class="form-item-head"><span>子打卡 ${index + 1}</span><button class="btn btn-sm btn-danger" type="button" data-act="remove-task-item">移除</button></div><div class="form-item-grid"><div class="field" style="margin:0"><label>项目名称</label><input class="input" data-item-title required maxlength="120" value="${esc(item.title)}" placeholder="例如：俯卧撑"></div><div class="field" style="margin:0"><label>截止时间</label><input class="input" data-item-deadline type="time" required value="${esc(timeLabel(item.deadline_time) || '23:59')}"></div></div><div class="field" style="margin:9px 0 0"><label>每周打卡日</label><div class="weekday">${WEEK.map((d, i) => `<label><input type="checkbox" data-weekday value="${i + 1}" ${days.includes(i + 1) ? 'checked' : ''}>${d}</label>`).join('')}</div></div><div class="field" style="margin:9px 0 0"><label><input type="checkbox" data-item-photo ${needPhoto ? 'checked' : ''}> 需要提交图片</label><span class="help">勾上=必须上传 1–3 张图片；不勾=学生点一下「完成」即可，不用交图。</span></div></div>`;
  }

  async function renderInvites() {
    if (!state.systemAdmin) throw new Error('not_system_admin');
    const invites = await readAll(() => cloud.database.from('campus_invite_codes').select('*').order('created_at', { ascending: false }).order('id'));
    const activeTeams = state.teams.filter((t) => !t.hidden);
    const noTeams = activeTeams.length === 0;
    const options = activeTeams.map((t) => `<option value="${t.id}">${esc(t.name)} · ${esc(t.team_code)}</option>`).join('');
    // 一个教师邀请码可同时绑定多个团队。
    const teamChecks = activeTeams.map((t) => `<label><input type="radio" name="team_ids" value="${t.id}"><span>${esc(t.name)}<span class="subtle"> · ${esc(t.team_code)}</span></span></label>`).join('');
    const rows = invites.map((invite) => {
      const ids = invite.team_ids && invite.team_ids.length ? invite.team_ids : (invite.team_id ? [invite.team_id] : []);
      const teamNames = ids.map((id) => (state.teams.find((t) => t.id === id) || {}).name).filter(Boolean);
      const teamText = invite.invite_type === 'teacher'
        ? (teamNames.length ? `${teamNames.join('、')}（${teamNames.length} 个）` : '团队已删除')
        : invite.invite_type === 'student' ? '学生注册后搜索团队' : (teamNames[0] || '团队已删除');
      const ended = invite.revoked_at || (invite.expires_at && invite.expires_at <= new Date().toISOString()) || invite.used_count >= invite.max_uses;
      const status = invite.revoked_at ? '<span class="pill pill-muted">已撤销</span>' : invite.expires_at && invite.expires_at <= new Date().toISOString() ? '<span class="pill pill-warn">已过期</span>' : invite.used_count >= invite.max_uses ? '<span class="pill pill-muted">名额已用完</span>' : '<span class="pill">有效</span>';
      return `<tr><td><span class="code">${esc(invite.code)}</span></td><td>${esc(roleText(invite.invite_type))}</td><td>${esc(teamText)}</td><td>${invite.used_count} / ${invite.max_uses}</td><td>${status}</td><td>${invite.revoked_at ? `<button class="btn btn-sm btn-danger" data-act="delete-invite" data-id="${invite.id}">删除</button>` : !ended ? `<button class="btn btn-sm" data-act="copy" data-copy="${esc(invite.code)}">复制</button> <button class="btn btn-sm btn-danger" data-act="revoke-invite" data-id="${invite.id}">撤销</button>` : ''}</td></tr>`;
    }).join('');
    return `${pageHead('邀请码管理', '', `<button class="btn" data-act="navigate" data-view="teams">校园团队</button>`)}${statsCards([{ value: activeTeams.length, label: '在用校园团队' }, { value: invites.filter((i) => !i.revoked_at && i.used_count < i.max_uses).length, label: '仍可使用的邀请码' }, { value: invites.reduce((n, i) => n + Math.max(0, i.max_uses - i.used_count), 0), label: '剩余注册名额' }, { value: invites.filter((i) => i.invite_type === 'teacher').length, label: '教师邀请码' }])}<div class="grid-2"><section class="card"><div class="card-head"><h2>创建邀请码</h2></div><form data-form="issue-invite" novalidate><div class="form-grid"><div class="field"><label for="invite_type">权限类型</label><select class="select" id="invite_type" name="type" data-act="invite-type"><option value="student">学生邀请码</option><option value="teacher">教师邀请码（自动加入全部团队）</option><option value="team_leader">校园团队负责人邀请码</option></select></div>${input('max_uses', '可注册人数', '10', { type: 'number', required: true, min: 1, max: 10000 })}<div class="field full invite-team-field hidden"><label>负责人所属校园团队</label><div class="student-checks" data-invite-teams>${teamChecks}</div><div class="notice notice-warn" data-invite-team-warning ${noTeams ? '' : 'hidden'}>当前没有在用校园团队。负责人邀请码必须绑定在用团队；请先新建校园团队。<button class="btn btn-sm" type="button" data-act="navigate" data-view="teams" style="margin-left:6px">新建校园团队</button></div></div>${input('expires_at', '有效期（可选）', '', { type: 'datetime-local' })}</div><div class="error" data-invite-error>${esc(state.error)}</div>${primaryButton('生成邀请码', 'issue-invite', 'btn-block')}</form>${state.inviteResults && state.inviteResults.length ? `<div class="notice" style="margin-top:10px"><strong>刚生成的邀请码</strong>${state.inviteResults.map((r) => `<div class="member-row"><span>${esc(r.teamName)}</span><span><span class="code">${esc(r.code)}</span> <button class="btn btn-sm" type="button" data-act="copy" data-copy="${esc(r.code)}">复制</button></span></div>`).join('')}</div>` : ''}</section><details class="card invite-rules"><summary>使用规则</summary><div class="member-row"><span>名额扣减</span><strong>成功完成授权时</strong></div><div class="member-row"><span>邀请码过期</span><strong>默认不过期</strong></div><div class="member-row"><span>邀请码撤销</span><strong>撤销后不能继续注册</strong></div></details></div><section class="card"><div class="card-head"><h2>已生成的邀请码</h2><span class="pill">${invites.length} 个</span></div><div class="table-wrap"><table class="table"><thead><tr><th>邀请码</th><th>类型</th><th>绑定团队</th><th>已用 / 上限</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows || '<tr><td colspan="6"><div class="empty">还没有邀请码。</div></td></tr>'}</tbody></table></div></section>`;
  }

  function reportStudentFilter(ctx) {
    if (state.view !== 'reports' || !state.studentFilter) return '';
    if (!ctx.members.some((m) => m.profile_id === state.studentFilter)) { state.studentFilter = ''; return ''; }
    return state.studentFilter;
  }
  function reportRange() {
    return { start: state.reportStart || today(), end: state.reportEnd || today() };
  }
  function reportSpan(start, end) {
    return Math.round((new Date(end + 'T12:00:00+08:00') - new Date(start + 'T12:00:00+08:00')) / 86400000) + 1;
  }
  async function fetchReportRows(ctx, start, end, classId, studentId, kind, maxRows) {
    const pageSize = 500;
    const out = [];
    let cursorDate = null, cursorKey = null;
    for (;;) {
      const page = await rpc('campus_report_rows', {
        p_team_id: ctx.team.id, p_start: start, p_end: end,
        p_class_id: classId || null, p_profile_id: studentId || null,
        p_kind: kind || null, p_cursor_date: cursorDate, p_cursor_key: cursorKey,
        p_page_size: pageSize
      });
      const rows = Array.isArray(page) ? page : [];
      out.push(...rows);
      if (rows.length < pageSize) break;
      const last = rows[rows.length - 1];
      cursorDate = last.row_date;
      cursorKey = last.row_key;
      if (out.length > 200000) throw new Error('报表超过 20 万行，请缩短日期范围');
      if (maxRows && out.length >= maxRows) break;
    }
    return maxRows ? out.slice(0, maxRows) : out;
  }
  function reportRowStatus(row) {
    if (row.kind === 'missing') return '未完成';
    if (row.kind === 'fact') return '基线前事实';
    if (row.kind === 'late') return '补交';
    return '按时';
  }
  async function renderReports() {
    if (!state.team) return selectTeamBanner('统计与导出', '按团队、班级和日期查看打卡');
    const { start, end } = reportRange();
    if (start > end) return `${pageHead('统计与导出', '开始日期必须早于结束日期')}<section class="card"><p class="inline-error">日期范围无效。</p><button class="btn" data-act="reset-report-range">重设为今天</button></section>`;
    if (reportSpan(start, end) > 92) return `${pageHead('统计与导出', '一次最多统计 92 天（含首尾）')}<section class="card"><p class="inline-error">所选时间范围超过 92 天，请缩短日期范围。</p><button class="btn" data-act="reset-report-range">重设为今天</button></section>`;
    const ctx = await teamContext(state.team.id, end, { withPhotos: false });
    const classFilter = state.reportClass || '';
    const filterStudent = reportStudentFilter(ctx);
    const filterProfile = filterStudent ? ctx.profileById[filterStudent] : null;
    const data = await rpc('campus_report_overview', {
      p_team_id: ctx.team.id, p_start: start, p_end: end,
      p_class_id: classFilter || null, p_profile_id: filterStudent || null
    });
    const complete = data.complete;
    const incomplete = data.incomplete;
    const missingRows = complete ? await fetchReportRows(ctx, start, end, classFilter, filterStudent, 'missing', 150) : [];
    const lateRows = complete ? await fetchReportRows(ctx, start, end, classFilter, filterStudent, 'late', 100) : [];
    const classOptions = ctx.classes.map((c) => `<option value="${c.id}" ${classFilter === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
    const planTable = complete && complete.plans.length
      ? complete.plans.map((row) => `<tr><td><strong>${esc(row.title)}</strong></td><td>${row.expected}</td><td>${row.done}</td><td>${row.missing}</td><td>${pct(row.done, row.expected)}</td></tr>`).join('')
      : '<tr><td colspan="5"><div class="empty">完整统计区间内没有应打卡任务。</div></td></tr>';
    const missingTable = missingRows.map((row) => `<tr><td>${dateLabel(row.row_date)}</td><td>${esc(row.display_name || '学生')}</td><td>${esc(row.class_name || '未分班')}</td><td>${esc(row.item_title || row.task_title || '')}</td></tr>`).join('');
    const lateTable = lateRows.map((row) => `<tr><td>${dateLabel(row.row_date)}</td><td>${esc(row.display_name || '学生')}</td><td>${esc(row.item_title || row.task_title || '')}</td><td>${fmtDuration(row.late_seconds)}</td><td>${row.submitted_at ? new Date(row.submitted_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : ''}</td></tr>`).join('');
    const segments = (data.segments || []).map((seg) => `${dateLabel(seg.from)}–${dateLabel(seg.to)} ${seg.complete ? '完整统计' : '历史规则不完整，仅展示打卡事实'}`).join('；');
    const classIncomplete = data.incomplete && data.incomplete.class_attribution === 'incomplete'
      ? ' 按班级筛选不包含基线前事实：当时的班级归属没有证据，不按今天的班级倒推。'
      : '';
    const completeness = `<div class="notice" style="margin-bottom:12px">${data.incomplete ? `基线 ${dateLabel(data.baseline)} 之前不补算应打卡、完成率和未打卡名单。` : `精确统计自 ${dateLabel(data.baseline)} 起。`}${classIncomplete}${segments ? ` 区间：${segments}。` : ''}跨基线时完成率只按完整区间计算。</div>`;
    const cards = complete
      ? [{ value: complete.expected, label: '应打卡项' }, { value: complete.done, label: '已打卡项' }, { value: pct(complete.done, complete.expected), label: '完整区间完成率' }, { value: complete.missing, label: '未完成项' }]
      : [{ value: incomplete ? incomplete.facts : 0, label: '基线前打卡事实' }, { value: incomplete ? incomplete.students : 0, label: '涉及学生' }, { value: incomplete ? incomplete.days : 0, label: '有记录天数' }, { value: '—', label: '应打卡/完成率不补算' }];
    return `${pageHead('统计与导出', `${ctx.team.name}`, '<button class="btn btn-primary" data-act="export-report">导出当前统计 CSV</button>')}<section class="card"><div class="filters"><label class="subtle">日期</label><input class="input" type="date" data-act="report-start" value="${esc(start)}"><span class="subtle">至</span><input class="input" type="date" data-act="report-end" value="${esc(end)}"><label class="subtle">班级</label><select class="select" data-act="report-class"><option value="">全部班级</option>${classOptions}</select>${filterStudent ? `<span class="pill">指定学生：${esc(filterProfile ? filterProfile.display_name : '学生')}</span><button class="btn btn-sm" data-act="clear-student-filter">查看全团队</button>` : ''}<button class="btn btn-sm" data-act="apply-report">查询</button></div>${completeness}</section>${statsCards(cards)}<section class="card"><div class="card-head"><h2>各任务完成情况</h2>${complete ? `<span class="pill">完整区间 ${dateLabel(complete.from)}–${dateLabel(complete.to)}</span>` : '<span class="pill pill-muted">基线前无应打卡推算</span>'}</div><div class="table-wrap"><table class="table"><thead><tr><th>任务模块</th><th>应打卡</th><th>已完成</th><th>未完成</th><th>完成率</th></tr></thead><tbody>${planTable}</tbody></table></div></section><section class="card"><div class="card-head"><h2>未打卡名单</h2><span class="pill pill-muted">${complete ? complete.missing : 0} 条</span></div><div class="table-wrap"><table class="table"><thead><tr><th>日期</th><th>学生</th><th>班级</th><th>未完成任务</th></tr></thead><tbody>${missingTable || `<tr><td colspan="4"><div class="empty">${complete ? '完整区间内没有未打卡项。' : '基线前只显示已有打卡事实，不生成未打卡名单。'}</div></td></tr>`}</tbody></table></div>${complete && complete.missing > 150 ? `<p class="help">页面显示前 150 条；导出的 CSV 包含全部 ${complete.missing} 条。</p>` : ''}</section><section class="card"><div class="card-head"><h2>补交记录</h2><span class="pill pill-muted">${complete ? complete.late_count : 0} 条</span></div>${lateTable ? `<div class="table-wrap"><table class="table"><thead><tr><th>日期</th><th>学生</th><th>任务</th><th>超时时长</th><th>提交时间</th></tr></thead><tbody>${lateTable}</tbody></table></div>` : '<div class="empty">完整区间没有补交记录。</div>'}</section>`;
  }
  async function reportCsvRows(ctx, start, end, classId, studentId, kind) {
    const rows = await fetchReportRows(ctx, start, end, classId, studentId, kind, null);
    const head = ['日期', '学生', '班级', '任务', '状态', '超时秒数', '提交时间', '完整性', '任务模块'];
    const body = rows.map((row) => [
      row.row_date,
      row.display_name || '',
      row.class_name || '未分班',
      row.item_title || row.task_title || '',
      reportRowStatus(row),
      row.kind === 'late' ? row.late_seconds : '',
      row.submitted_at ? new Date(row.submitted_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '',
      row.complete ? '完整' : '历史不完整',
      row.task_title || ''
    ]);
    return { head, body };
  }
  function formData(form) { return Object.fromEntries(new FormData(form).entries()); }
  function buttonBusy(button, label) { if (!button) return () => {}; const before = button.textContent; button.disabled = true; button.textContent = label || '处理中…'; return () => { button.disabled = false; button.textContent = before; }; }
  function currentTeamRole(teamId) { const row = state.memberships.find((m) => m.team_id === teamId && m.active); return row && row.role; }
  function csvCell(value) {
    const raw = String(value == null ? '' : value);
    const safe = /^[\s]*[=+\-@]/u.test(raw) ? `'${raw}` : raw;
    return `"${safe.replace(/"/g, '""')}"`;
  }
  function downloadCsv(name, rows) {
    const content = '\ufeff' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function filenameDate(value) { return String(value || today()).replace(/-/g, ''); }
  async function exportReport(classId) {
    if (!state.team) throw new Error('请先选择校园团队');
    const { start, end } = reportRange();
    if (reportSpan(start, end) > 92) throw new Error('一次最多统计 92 天（含首尾）');
    const ctx = await teamContext(state.team.id, end, { withPhotos: false });
    const scopeClassId = classId || '';
    const studentId = reportStudentFilter(ctx);
    const { head, body } = await reportCsvRows(ctx, start, end, scopeClassId, studentId, null);
    downloadCsv(`校园团队打卡-${filenameDate(start)}-${filenameDate(end)}.csv`, [head, ...body]);
    notify(`统计已导出（${body.length} 行）`);
  }
  async function exportMissing() {
    if (!state.team) throw new Error('请先选择校园团队');
    const { start, end } = reportRange();
    if (reportSpan(start, end) > 92) throw new Error('一次最多统计 92 天（含首尾）');
    const ctx = await teamContext(state.team.id, end, { withPhotos: false });
    const classId = state.view === 'classes' ? state.selectedClass || '' : state.view === 'reports' ? state.reportClass || '' : '';
    const studentId = reportStudentFilter(ctx);
    const { head, body } = await reportCsvRows(ctx, start, end, classId, studentId, 'missing');
    downloadCsv(`未打卡名单-${filenameDate(start)}-${filenameDate(end)}.csv`, [head, ...body]);
    notify(`已导出 ${body.length} 条未完成记录`);
  }
  async function compressImage(file, maxEdge, quality) {
    if (!file || !/^image\/(jpeg|png|webp)$/i.test(file.type)) throw new Error('请选择 JPG、PNG 或 WebP 图片');
    let bitmap;
    try { bitmap = await createImageBitmap(file); }
    catch (_) { throw new Error('无法读取这张图片'); }
    const scale = Math.min(1, (maxEdge || 1600) / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale)), h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
    canvas.getContext('2d', { alpha: false }).drawImage(bitmap, 0, 0, w, h);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality || .78));
    if (bitmap.close) bitmap.close();
    if (!blob) throw new Error('图片压缩失败');
    return { blob, width: w, height: h };
  }
  async function renderStudentSubmit() {
    if (!state.team || !state.checkinItemId) return renderDashboard();
    const day = state.checkinDate || today();
    const ctx = await teamContext(state.team.id, day);
    const item = Object.values(ctx.boardItemsByPlan || {}).flat().find((i) => i.id === state.checkinItemId)
      || ctx.items.find((i) => i.id === state.checkinItemId);
    if (!item) return `${pageHead('上传图片', '任务不存在或已结束')}<button class="btn" data-act="navigate" data-view="dashboard">返回</button>`;
    const plan = ctx.boardPlanById[item.task_plan_id] || ctx.planById[item.task_plan_id];
    const previews = state.pendingPhotos.map((file, i) => `<figure class="photo-card"><img src="${esc(URL.createObjectURL(file))}" alt="待上传图片"><figcaption>图片 ${i + 1} · ${esc((file.size / 1024 / 1024).toFixed(1))} MB</figcaption></figure>`).join('');
    return `${pageHead('上传打卡图片', `${ctx.team.name} · ${plan ? plan.title : ''} · ${item.title}`, '<button class="btn" data-act="cancel-checkin">返回团队</button>')}<div class="grid-2"><section class="card"><div class="card-head"><h2>${esc(item.title)}</h2><span class="pill">${esc(timeLabel(item.deadline_time))} 截止</span></div><p class="help">每周${(item.weekdays || []).map((n) => WEEK[n - 1]).join('、')}打卡；截止后 24 小时内可补交并记录超时时长。</p><form data-form="submit-checkin"><input type="hidden" name="task_item_id" value="${item.id}"><input type="hidden" name="checkin_date" value="${esc(day)}"><div class="field"><label for="campus-photo-files">打卡图片（最多 3 张）</label><input class="input" id="campus-photo-files" type="file" accept="image/jpeg,image/png,image/webp" multiple data-act="photo-files"><span class="help">图片会压缩后上传；单张长边最大 1600 像素。</span></div><div class="photo-grid">${previews || '<div class="drop-area">选择 1–3 张图片，提交后保存为本团队成员可见</div>'}</div><div class="error">${esc(state.error)}</div><div class="btn-row" style="margin-top:13px">${primaryButton('提交图片打卡', 'submit-checkin')}<button class="btn" type="button" data-act="cancel-checkin">取消</button></div></form></section><section class="card"><div class="card-head"><h2>打卡规则</h2></div><div class="member-row"><span>内容</span><strong>只包含图片</strong></div><div class="member-row"><span>图片数量</span><strong>最多 3 张</strong></div><div class="member-row"><span>补交时间</span><strong>截止后 24 小时内</strong></div><div class="notice" style="margin-top:12px">打卡图片会显示给本校园团队成员。其他团队成员无法查看。</div></section></div>`;
  }

  async function handleSubmit(event) {
    const form = event.target.closest('form[data-form]');
    if (!form) return;
    event.preventDefault();
    if (state.busy) return;
    const type = form.dataset.form;
    const data = new FormData(form);
    const submitBtn = form.querySelector('[type="submit"]');
    const finish = buttonBusy(submitBtn);
    state.busy = true;
    try {
      if (type === 'login') {
        const account = normalizeLogin(data.get('account'));
        const password = String(data.get('password') || '');
        if (!account) throw new Error('请输入账号或邮箱');
        if (account.indexOf('@') >= 0) {
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(account)) throw new Error('邮箱格式不正确');
        } else if (!LOGIN_RE.test(account)) {
          throw new Error('账号需 3–20 位：小写字母或数字开头，可含 . _ -');
        }
        state.lastAccount = account;
        const result = await cloud.auth.signInWithPassword({ email: loginToEmail(account), password });
        if (result.error) throw result.error;
        if (!result.data) throw new Error('登录后没有取得会话，请稍后重试');
        await resolveIdentity();
        state.view = !state.profile && !state.systemAdmin ? 'unregistered' : (state.systemAdmin && !state.profile ? 'invites' : 'dashboard');
        await render();
      } else if (type === 'register' || type === 'register-existing') {
        const name = String(data.get('full_name') || '').trim();
        const code = String(data.get('invite_code') || '').trim().toUpperCase();
        const chosenTeam = null;
        if (!name || name.length > 80) throw new Error('姓名需填写且不能超过 80 个字');
        if (!code) throw new Error('请输入邀请码');
        if (type === 'register') {
          const login = normalizeLogin(data.get('login'));
          const password = String(data.get('password') || ''), confirm = String(data.get('confirm_password') || '');
          if (!LOGIN_RE.test(login)) throw new Error('账号需 3–20 位：小写字母或数字开头，可含 . _ -');
          if (password.length < 6) throw new Error('密码至少 6 位');
          if (password !== confirm) throw new Error('两次输入的密码不一致');
          const email = loginToEmail(login);
          state.lastAccount = login;
          let result = await cloud.auth.signUp({ email, password, options: { data: { full_name: name, login_name: login } } });
          if (result.error && !/already|registered/i.test(result.error.message || '')) throw result.error;
          let user = result.data && result.data.user;
          if (!user) {
            const retry = await cloud.auth.signInWithPassword({ email, password });
            if (retry.error) throw new Error(/already|registered/i.test((result.error && result.error.message) || '') ? '这个账号已经注册，请登录或重置密码。' : '账号已创建，但还没有登录会话，请返回登录后重试。');
            user = retry.data && retry.data.user;
          }
          if (!user) throw new Error('注册成功，但没有取得登录会话。请返回登录后再用邀请码完成校园登记。');
          try {
            await registerWithInvite(code, name, chosenTeam);
            try { await rpc('campus_set_login_name', { p_login: login }); }
            catch (nameError) { notify('账号名没写进去（' + errText(nameError) + '），请联系管理员补登记', 7000); }
            await resolveIdentity();
            state.pendingFullName = '';
            state.view = state.systemAdmin && !state.profile ? 'invites' : state.profile && state.profile.account_type === 'teacher' ? 'teams' : 'dashboard';
            await render();
            notify('校园账号已开通');
            return;
          } catch (registrationError) {
            if (/already_registered/i.test((registrationError && registrationError.message) || '')) {
              await resolveIdentity();
              if (state.profile || state.systemAdmin) {
                state.view = state.systemAdmin && !state.profile ? 'invites' : state.profile && state.profile.account_type === 'teacher' ? 'teams' : 'dashboard';
                await render();
                notify('这个账号已经完成校园版登记');
                return;
              }
            }
            state.session = user;
            state.pendingFullName = name;
            state.profile = null;
            state.systemAdmin = false;
            state.memberships = [];
            state.teams = [];
            state.team = null;
            state.view = 'unregistered';
            await render();
            notify(`账号已创建，但邀请码登记未完成（${errText(registrationError)}）。请用该账号和密码登录后继续邀请码注册，或直接在此输入有效邀请码。`, 7000);
            return;
          }
        }
        const reg = await registerWithInvite(code, name, chosenTeam);
        if (state.lastAccount && LOGIN_RE.test(state.lastAccount)) {
          try { await rpc('campus_set_login_name', { p_login: state.lastAccount }); } catch (_) { /* 账号名已被占用时保留邮箱登录 */ }
        }
        await resolveIdentity();
        state.pendingFullName = '';
        state.view = state.profile ? state.profile.account_type === 'teacher' ? 'teams' : 'dashboard' : 'invites';
        await render();
        notify(reg && reg.team_id ? '已登记并绑定教师团队' : '校园身份已登记');
      } else if (type === 'reset-password') {
        const login = normalizeLogin(data.get('login'));
        const code = String(data.get('invite_code') || '').trim().toUpperCase();
        const password = String(data.get('new_password') || ''), confirm = String(data.get('confirm_password') || '');
        if (!LOGIN_RE.test(login)) throw new Error('账号需 3–20 位：小写字母或数字开头，可含 . _ -');
        if (!code) throw new Error('请输入学员邀请码');
        if (password.length < 6) throw new Error('新密码至少 6 位');
        if (password !== confirm) throw new Error('两次输入的新密码不一致');
        const res = await rpc('campus_reset_password_with_invite', { p_login: login, p_invite: code, p_new_password: password }).catch((error) => ({ error: String((error && error.message) || error) }));
        if (res && res.error) {
          const map = {
            login_format: '账号格式不正确（3–20 位小写字母或数字）',
            password_too_short: '新密码至少 6 位',
            invite_required: '请输入学员邀请码',
            rate_limited: '输错次数太多，请 15 分钟后再试',
            invalid: '账号或邀请码不对，请核对后重试'
          };
          throw new Error(map[res.error] || '改密失败，请稍后再试');
        }
        state.lastAccount = login;
        state.view = 'login';
        state.error = '';
        await render();
        notify('密码已重设，请用新密码登录');
      } else if (type === 'change-password') {
        const current = String(data.get('current_password') || '');
        const pw = String(data.get('new_password') || ''), confirm = String(data.get('confirm_password') || '');
        if (!current) throw new Error('请输入当前密码');
        if (pw.length < 6) throw new Error('新密码至少 6 位');
        if (pw !== confirm) throw new Error('两次输入的新密码不一致');
        const email = (state.session && state.session.email) || '';
        const check = await cloud.auth.signInWithPassword({ email, password: current });
        if (check.error) throw new Error('当前密码不对');
        const updated = await cloud.auth.updateUser({ password: pw });
        if (updated.error) throw updated.error;
        try { await rpc('campus_clear_must_change'); } catch (_) { /* 老库没有该函数时忽略 */ }
        state.mustChangePassword = false;
        state.view = 'dashboard';
        await render();
        notify('密码已更新');
      } else if (type === 'create-team') {
        const result = await rpc('campus_create_team', { p_name: String(data.get('team_name') || '').trim() });
        await resolveIdentity(); state.view = 'dashboard'; await render(); notify('校园团队已创建，团队代号：' + result.team_code, 6000);
      } else if (type === 'admin-create-team') {
        const name = String(data.get('admin_team_name') || '').trim();
        const account = normalizeLogin(data.get('admin_first_leader'));
        const email = account ? loginToEmail(account) : '';
        state.adminTeamName = name;
        state.adminFirstLeader = email;
        state.adminCreateError = '';
        state.adminLookup = null;
        if (!name || name.length > 80) throw new Error('请输入 1–80 个字的校园团队名称');
        if (!email) {
          const result = await rpc('campus_admin_create_team', { p_name: name, p_leader_email: null });
          state.adminTeamName = ''; state.adminFirstLeader = '';
          await resolveIdentity(); state.view = 'teams'; await render();
          notify('校园团队已创建，团队代号：' + result.team_code + '；可继续授权负责人', 7000);
          return;
        }
        const lookup = await rpc('campus_admin_lookup_account', { p_email: email, p_team_id: null, p_team_name: name });
        if (!lookup || !lookup.found) throw new Error((lookup && lookup.reason) || 'account_not_found');
        if (!lookup.eligible) throw new Error(lookup.reason || 'lookup_stale');
        state.adminLookup = { mode: 'create', name, teamName: name, teamId: null, teamCode: '', lookup };
        state.adminGrantError = '';
        await render();
        notify('请核对账号和生效时间后确认；确认前不会创建团队');
      } else if (type === 'admin-lookup-leader') {
        const teamId = String(data.get('team_id') || '');
        const email = loginToEmail(normalizeLogin(data.get('admin_leader_account')));
        state.adminTeamId = teamId;
        state.adminLeaderEmail = email;
        state.adminGrantError = '';
        state.adminLookup = null;
        if (!teamId) throw new Error('请选择校园团队');
        if (!String(data.get('admin_leader_account') || '').trim()) throw new Error('请输入已注册账号');
        const lookup = await rpc('campus_admin_lookup_account', { p_email: email, p_team_id: teamId });
        if (!lookup || !lookup.found) throw new Error((lookup && lookup.reason) || 'account_not_found');
        if (!lookup.eligible) throw new Error(lookup.reason || 'lookup_stale');
        const team = lookup.target_team || {};
        state.adminLookup = { mode: 'grant', teamId, teamName: team.name || '', teamCode: team.team_code || '', lookup };
        await render();
        notify('请核对账号、团队和生效时间后确认；确认前不写入');
      } else if (type === 'search-team') {
        const list = await rpc('campus_lookup_team_code', { p_code: String(data.get('code') || '').trim().toUpperCase() });
        state.searchTeam = Array.isArray(list) ? list[0] || null : list;
        if (!state.searchTeam) throw new Error('没有找到这个校园团队代号');
        await render();
      } else if (type === 'search-class') {
        const list = await rpc('campus_lookup_class_code', { p_code: String(data.get('code') || '').trim().toUpperCase() });
        state.searchClass = Array.isArray(list) ? list[0] || null : list;
        if (!state.searchClass) throw new Error('没有找到可加入的班级。请先加入班级所在团队。');
        await render();
      } else if (type === 'join-teacher') {
        const reg = await rpc('campus_register_with_invite', { p_code: String(data.get('invite_code') || '').trim().toUpperCase(), p_full_name: state.profile.display_name });
        await resolveIdentity(); state.view = 'teams'; await render(); notify(reg && reg.team_id ? '已绑定新的校园团队' : '已完成');
      } else if (type === 'create-class') {
        const result = await rpc('campus_create_class', { p_team_id: data.get('team_id'), p_name: String(data.get('class_name') || '').trim() });
        state.view = 'classes'; await render(); notify('班级已创建，代号：' + result.class_code, 6000);
      } else if (type === 'task-plan') {
        const scope = String(data.get('scope') || 'team');
        if (state.profile && state.profile.account_type === 'team_leader' && scope !== 'team') throw new Error('负责人只能向本校园团队布置任务');
        const rawItems = [...form.querySelectorAll('[data-task-item]')].map((row) => ({
          id: row.dataset.itemId || '', title: row.querySelector('[data-item-title]').value.trim(),
          deadline_time: row.querySelector('[data-item-deadline]').value,
          weekdays: [...row.querySelectorAll('[data-weekday]:checked')].map((x) => Number(x.value)),
          requires_photo: Boolean(row.querySelector('[data-item-photo]') && row.querySelector('[data-item-photo]').checked)
        }));
        if (!rawItems.length) throw new Error('任务至少需要一个子打卡项目');
        if (rawItems.some((item) => !item.title || !item.deadline_time || !item.weekdays.length)) throw new Error('请填写每项名称、截止时间和至少一个打卡日');
        const selected = scope === 'selected_students' ? [...form.querySelectorAll('[name="student_ids"]:checked')].map((x) => x.value) : [];
        if (scope === 'selected_students' && !data.get('class_id')) throw new Error('请先选择班级');
        if (scope === 'selected_students' && !selected.length) throw new Error('请至少选择一名班级学生');
        const result = await rpc('campus_save_task_plan', {
          p_plan_id: form.dataset.plan || null, p_team_id: state.team.id,
          p_title: String(data.get('plan_title') || '').trim(), p_scope: scope,
          p_class_id: scope === 'team' ? null : (data.get('class_id') || null),
          p_starts_on: data.get('starts_on') || today(),
          p_student_ids: scope === 'selected_students' ? selected : [], p_items: rawItems
        });
        state.editPlan = null; state.planClassId = ''; state.view = 'tasks'; await render();
        notify(result && result.pending
          ? '已保存，将于 ' + dateLabel(result.effective_on) + ' 00:00 生效；今天仍按原规则'
          : (form.dataset.plan ? '任务已更新' : '任务已发布'), 5000);
      } else if (type === 'directory-search') {
        state.directorySearch = String(data.get('search') || '').trim(); state.directoryType = String(data.get('account_type') || ''); state.directoryTeam = String(data.get('team_id') || ''); state.directoryClass = String(data.get('class_id') || ''); state.directoryRows = await rpc('campus_admin_account_directory', { p_search: state.directorySearch || null, p_team_id: state.directoryTeam || null, p_class_id: state.directoryClass || null }); state.view = 'directory'; await render();
      } else if (type === 'issue-invite') {
        const inviteType = String(data.get('type') || 'student');
        const maxUses = Number(data.get('max_uses'));
        const teamIds = data.getAll('team_ids').map(String).filter(Boolean);
        const exp = String(data.get('expires_at') || '').trim();
        const expires = exp ? new Date(exp + '+08:00').toISOString() : null;
        const activeTeamCount = state.teams.filter((t) => !t.hidden).length;
        if (!Number.isInteger(maxUses) || maxUses < 1) throw new Error('可注册人数需为大于 0 的整数');
        if (inviteType === 'teacher') {
          const result = await rpc('campus_issue_invite', { p_type: inviteType, p_max_uses: maxUses, p_team_id: null, p_expires_at: expires, p_team_ids: [] });
          state.inviteResults = []; await render(); notify('教师邀请码已生成：' + result.code + '（注册后自动加入全部校园团队）', 9000); return;
        }
        if (inviteType !== 'team_leader') {
          const result = await rpc('campus_issue_invite', {
            p_type: inviteType, p_max_uses: maxUses, p_team_id: null, p_expires_at: expires
          });
          state.inviteResults = [];
          await render();
          notify('邀请码已生成：' + result.code + '（请复制并发给注册者）', 8000);
          return;
        }
        if (inviteType === 'team_leader' && !teamIds.length) {
          throw new Error(activeTeamCount ? '负责人邀请码请选择一个校园团队。' : '当前没有在用校园团队。请先新建校园团队，再生成负责人邀请码。');
        }
        const names = teamIds.map((id) => {
          const t = state.teams.find((x) => x.id === id);
          return t ? t.name : '未知团队';
        });
        let result;
        try {
          result = await rpc('campus_issue_invite', {
            p_type: 'team_leader', p_max_uses: maxUses, p_team_id: teamIds[0],
            p_expires_at: expires, p_team_ids: teamIds
          });
          state.inviteResults = [{ teamName: names.join('、'), code: result.code }];
          await render();
          notify(`负责人邀请码已生成：${result.code}（绑定 ${names[0]}）`, 9000);
        } catch (error) {
          // 旧库兼容：负责人邀请码按所选团队生成一个码。
          const message = String((error && error.message) || error);
          if (!/p_team_ids|PGRST202|does not exist|schema cache/i.test(message)) throw error;
          const results = [];
          for (const id of teamIds) {
            const t = state.teams.find((x) => x.id === id);
            const one = await rpc('campus_issue_invite', {
              p_type: 'team_leader', p_max_uses: maxUses, p_team_id: id, p_expires_at: expires
            });
            results.push({ teamName: t ? t.name : '未知团队', code: one.code });
          }
          state.inviteResults = results;
          await render();
          notify(`已生成负责人邀请码：${results.map((r) => r.code).join('、')}`, 10000);
        }
      } else if (type === 'submit-checkin') {
        const files = state.pendingPhotos.slice(0, 3);
        if (!files.length) throw new Error('请选择至少一张打卡图片');
        const taskId = String(data.get('task_item_id'));
        const checkinDate = String(data.get('checkin_date') || today());
        const uid = state.session.id, teamId = state.team.id, folder = crypto.randomUUID();
        const uploaded = [], photos = [];
        try {
          for (let i = 0; i < files.length; i += 1) {
            const original = await compressImage(files[i], 1600, .78);
            const thumb = await compressImage(files[i], 400, .72);
            const base = `campus/${teamId}/${uid}/${folder}/${i + 1}`;
            const path = `${base}.jpg`, thumbPath = `${base}_t.jpg`;
            const up = await cloud.storage.uploadTo('campus-checkins', path, original.blob, { contentType: 'image/jpeg', cacheControl: '3600', upsert: false });
            if (up.error) throw up.error;
            uploaded.push(path);
            const thumbUp = await cloud.storage.uploadTo('campus-checkins', thumbPath, thumb.blob, { contentType: 'image/jpeg', cacheControl: '3600', upsert: false });
            if (thumbUp.error) throw thumbUp.error;
            uploaded.push(thumbPath);
            photos.push({ path, thumb_path: thumbPath, width: original.width, height: original.height, bytes: original.blob.size });
          }
          await rpc('campus_submit_checkin', { p_task_item_id: taskId, p_checkin_date: checkinDate, p_photos: photos });
        } catch (error) {
          if (uploaded.length) await cloud.storage.removeFrom('campus-checkins', uploaded).catch(() => null);
          throw error;
        }
        state.pendingPhotos = []; state.checkinItemId = null; state.checkinDate = null; state.view = 'dashboard'; await render(); notify('图片已保存，团队成员可以查看');
      }
    } catch (error) {
      console.error('[campus action]', error);
      state.error = errText(error);
      notify(state.error, 4500);
      if (type === 'login') { state.view = 'login'; await render(); }
      else if (type === 'issue-invite') {
        const box = document.querySelector('[data-invite-error]');
        if (box) box.textContent = state.error;
      } else if (type === 'admin-create-team') {
        state.adminCreateError = state.error;
        await render();
      } else if (type === 'admin-lookup-leader') {
        state.adminGrantError = state.error;
        await render();
      }
    } finally {
      state.busy = false;
      finish();
    }
  }

  function updateScopeFields() {
    const scope = document.getElementById('plan_scope') && document.getElementById('plan_scope').value;
    document.querySelectorAll('.scope-class').forEach((el) => el.classList.toggle('hidden', scope === 'team'));
    document.querySelectorAll('.scope-students').forEach((el) => el.classList.toggle('hidden', scope !== 'selected_students'));
    const classSelect = document.getElementById('class_id');
    if (classSelect) classSelect.required = scope !== 'team';
    updatePlanStudentOptions(false);
  }
  function updatePlanStudentOptions(clearDisallowed) {
    const classSelect = document.getElementById('class_id');
    const classId = classSelect && classSelect.value;
    document.querySelectorAll('[data-plan-student]').forEach((label) => {
      const disallowed = Boolean(classId && label.dataset.classId !== classId);
      label.hidden = disallowed;
      if (disallowed && clearDisallowed) {
        const checkbox = label.querySelector('input[name="student_ids"]');
        if (checkbox) checkbox.checked = false;
      }
    });
  }
  function updateInviteFields() {
    const type = document.getElementById('invite_type') && document.getElementById('invite_type').value;
    const block = document.querySelector('.invite-team-field');
    const boxes = [...document.querySelectorAll('[data-invite-teams] input[name="team_ids"]')];
    const warning = document.querySelector('[data-invite-team-warning]');
    const isLeader = type === 'team_leader';
    if (block) block.classList.toggle('hidden', !isLeader);
    boxes.forEach((box) => {
      box.disabled = !isLeader;
      if (!isLeader) box.checked = false;
    });
    if (warning) warning.hidden = !(isLeader && !boxes.length);
  }

  async function onAction(event) {
    const button = event.target.closest('[data-act]');
    if (!button) return;
    const action = button.dataset.act;
    if (button.matches('select,input')) return;
    if (action === 'toggle-password') {
      const field = document.getElementById(button.dataset.target);
        if (field) {
          const visible = field.type === 'password';
          field.type = visible ? 'text' : 'password';
          button.setAttribute('aria-label', visible ? '隐藏密码' : '显示密码');
          button.setAttribute('aria-pressed', String(visible));
        }
      return;
    }
    if (action === 'form-submit') return;
    try {
      if (action === 'show-login') { state.error = ''; state.view = 'login'; state.registerInvite = null; await render(); }
      else if (action === 'show-register') { state.error = ''; state.registerInvite = null; state.view = 'register'; await render(); }
      else if (action === 'show-forgot') { state.error = ''; state.view = 'forgot'; await render(); }
      else if (action === 'open-password') { state.error = ''; state.view = 'password'; await render(); }
      else if (action === 'accounts-retry') { state.accountsTeams = null; state.accountsTeamError = ''; await render(); }
      else if (action === 'accounts-role') {
        if (state.accountsBusy) return;
        const role = button.dataset.role || 'student';
        if (role === (state.accountsRole || 'student')) return;
        state.accountsRole = role;
        state.accountsDraft = [];
        state.accountsProgress = '';
        state.view = 'accounts';
        await loadTeamOverview();
        await render();
      } else if (action === 'accounts-remove' || action === 'accounts-clear-preview') {
        if (state.accountsBusy) return;
        const draft = state.accountsDraft || [];
        if (action === 'accounts-clear-preview') {
          state.accountsDraft = draft.filter((r) => r.status === 'done');
        } else {
          const index = Number(button.dataset.idx);
          if (!Number.isInteger(index) || !draft[index] || draft[index].status === 'done') return;
          state.accountsDraft = draft.filter((_, i) => i !== index);
        }
        state.accountsInput = state.accountsDraft.filter((r) => r.status !== 'done').map((r) => r.name).join('\n');
        state.accountsProgress = '';
        await render();
      } else if (action === 'accounts-preview') {
        if (state.accountsBusy) return;
        const box = document.querySelector('#account-names');
        const names = String(box ? box.value : '').split('\n').map((s) => s.trim()).filter(Boolean);
        if (!names.length) throw new Error('请输入姓名，一行一个');
        if (names.length > 50) throw new Error('一次最多 50 个姓名');
        const sessionAtStart = state.session;
        state.accountsInput = names.join('\n');
        state.accountsBusy = true;
        button.disabled = true;
        try {
          if (!(await loadPinyin())) throw new Error('拼音组件没加载成功，请刷新后重试');
          const role = state.accountsRole || 'student';
          const needsTeam = role !== 'student';
          await loadTeamOverview();
          const teams = state.accountsTeams || [];
          const pickable = teams.filter((t) => !t.hidden && (role !== 'team_leader' || !t.current_leader_count));
          if (needsTeam && !pickable.length) throw new Error(role === 'team_leader' ? '没有可选团队：现有团队都已有负责人' : '没有可选团队，请先新建校园团队');
          state.accountsInput = names.join('\n');
          // 序号按“建号先后顺序”全局递增：先查现有账号里最大的三位数，再往后接力，不按姓氏分组重头数。
          const existing = await readAll(() => cloud.database.from('campus_profiles').select('login_name').order('login_name'));
          let globalSeq = 0;
          for (const row of existing) {
            const m = /^[a-z]{1,17}(\d{3})$/.exec(String(row.login_name || '').toLowerCase());
            if (m) globalSeq = Math.max(globalSeq, Number(m[1]));
          }
          const draft = [];
          for (const name of names) {
            const prefix = accountPrefix(name);
            if (!prefix || prefix.length > 17) throw new Error('无法生成姓名首字母账号：' + name);
            let seq = globalSeq + 1;
            let login = seq <= 999 ? prefix + pad3(seq) : '';
            let available = false;
            while (seq <= 999) {
              const res = await rpc('campus_login_available', { p_login: login });
              if (res && res.available) { available = true; break; }
              seq += 1; login = seq <= 999 ? prefix + pad3(seq) : '';
            }
            globalSeq = seq;
            draft.push({
              name, login, role,
              teamId: needsTeam ? pickable[0].id : '',
              status: available ? 'ok' : 'taken',
              note: available ? '' : '账号序号 001–999 已用完'
            });
          }
          if (state.session !== sessionAtStart) return;
          state.accountsDraft = draft;
          state.accountsProgress = '';
        } finally {
          state.accountsBusy = false;
          if (state.session === sessionAtStart) await render();
        }
        if (state.session === sessionAtStart && state.view === 'accounts') {
          notify(`已生成 ${state.accountsDraft.length} 个${roleLabel(state.accountsRole || 'student')}账号预览`);
          if (window.matchMedia('(max-width:850px)').matches) app.querySelector('.accounts-preview')?.scrollIntoView({ block: 'start' });
        }
      } else if (action === 'accounts-create') {
        const draft = state.accountsDraft || [];
        if (!draft.length) throw new Error('先点「生成账号预览」');
        if (state.accountsBusy) return;
        if (draft.some((r) => r.status === 'taken' || !r.login)) throw new Error('请先移除无法创建的预览');
        const role = state.accountsRole || 'student';
        if (role !== 'student' && draft.some((r) => !r.teamId)) throw new Error('有账号还没选团队');
        state.accountsBusy = true;
        let done = 0, failed = 0, i = 0;
        for (const row of draft) {
          i += 1;
          if (row.status === 'done') { done += 1; continue; }
          state.accountsProgress = `正在创建 ${i} / ${draft.length}：${row.name}（${row.login}）`;
          await render();
          try {
            const res = await rpc('campus_admin_create_account', {
              p_name: row.name, p_login: row.login, p_password: '123456',
              p_role: role, p_team_id: role === 'student' ? null : row.teamId
            }).catch((error) => ({ error: String((error && error.message) || error) }));
            if (res && res.ok) {
              row.status = 'done';
              row.note = res.effective_on ? `${res.team_name || ''} · ${res.effective_on} 生效` : '初始密码 123456';
              done += 1;
            } else {
              row.status = 'fail';
              row.note = ({
                login_taken: '账号已被占用', login_format: '账号格式不对', name_invalid: '姓名不合法',
                password_too_short: '初始密码太短', admin_only: '没有管理员权限', role_invalid: '角色不合法',
                team_required: '需要选择团队', team_not_found: '团队不存在', team_hidden: '团队已隐藏',
                team_has_leader: '该团队已有负责人'
              })[res && res.error] || (res && res.error) || '未知错误';
              failed += 1;
            }
          } catch (error) { row.status = 'fail'; row.note = errText(error); failed += 1; }
        }
        state.accountsBusy = false;
        state.accountsProgress = `完成：成功 ${done} 个，失败 ${failed} 个。成功的账号可导出 CSV 发出去。`;
        state.accountsTeams = null;
        await loadTeamOverview();
        await render();
        notify(`批量建号结束：成功 ${done}，失败 ${failed}`, 7000);
      } else if (action === 'accounts-export') {
        const rows = (state.accountsDraft || []).filter((r) => r.status === 'done');
        if (!rows.length) throw new Error('还没有创建成功的账号');
        const teams = state.accountsTeams || [];
        const teamName = (id) => { const t = teams.find((x) => x.id === id); return t ? t.name : ''; };
        downloadCsv('校园账号-' + today().replace(/-/g, '') + '.csv', [
          ['姓名', '账号', '初始密码', '角色', '团队'],
          ...rows.map((r) => [r.name, r.login, '123456', roleLabel(r.role || 'student'), teamName(r.teamId)])
        ]);
        notify(`已导出 ${rows.length} 个账号`);
      } else if (action === 'directory-export') {
        const rows = (state.directoryRows || []).filter((r) => !state.directoryType || r.account_type === state.directoryType);
        if (!rows.length) throw new Error('当前筛选没有账号可导出');
        const label = ({ student: '学生', teacher: '教师', team_leader: '团队负责人' })[state.directoryType] || '全部';
        const head = ['姓名', '账号', '角色', '校园团队', '班级'];
        const body = rows.map((r) => [
          r.display_name || '',
          r.login_name || '',
          roleText(r.account_type),
          r.team_name ? r.team_name + (r.team_code ? ' · ' + r.team_code : '') : '',
          r.class_name || ''
        ]);
        downloadCsv('账号列表-' + label + '-' + today().replace(/-/g, '') + '.csv', [head, ...body]);
        notify(`已导出 ${rows.length} 个账号（${label}），不含密码`);
      } else if (action === 'directory-reset-password') {
        if (state.directoryBusy) return; state.directoryBusy = true; try { const r = await rpc('campus_admin_reset_password', { p_profile_id: button.dataset.profile }); await render(); notify('临时密码：' + r.temporary_password, 12000); } finally { state.directoryBusy = false; }
      } else if (action === 'logout') {
        const res = await cloud.auth.signOut(); if (res && res.error) throw res.error;
        state.session = null; state.profile = null; state.systemAdmin = false; state.studentFilter = ''; state.view = 'login'; await render();
      } else if (action === 'reload' || action === 'refresh') {
        if (state.session) await resolveIdentity(); await render();
      } else if (action === 'navigate') {
        if (state.view === 'reports' && button.dataset.view !== 'reports') state.studentFilter = '';
        state.view = button.dataset.view; state.error = ''; state.editPlan = null; state.planClassId = ''; state.checkinItemId = null; state.matrixText = ''; await render();
      } else if (action === 'choose-team') {
        if (!(await switchTeam(button.dataset.team))) throw new Error('团队不存在或已不可访问');
        state.view = 'dashboard'; await render();
      } else if (action === 'view-team-report') {
        if (!(await switchTeam(button.dataset.team))) throw new Error('团队不存在或已不可访问');
        state.view = 'reports'; await render();
      } else if (action === 'join-team') {
        const code = button.dataset.code || (document.getElementById('team-search-code') && document.getElementById('team-search-code').value) || (state.searchTeam && state.searchTeam.team_code);
        if (!code) throw new Error('请先搜索校园团队代号');
        await rpc('campus_join_team', { p_code: code }); state.searchTeam = null; await resolveIdentity(); state.view = 'dashboard'; await render(); notify('已加入校园团队');
      } else if (action === 'join-class') {
        const code = button.dataset.code || (state.searchClass && state.searchClass.class_code);
        if (!code) throw new Error('请先搜索班级代号');
        await rpc('campus_join_class', { p_code: code }); state.searchClass = null; await render(); notify('已加入班级');
      } else if (action === 'copy') {
        await navigator.clipboard.writeText(button.dataset.copy || ''); notify('已复制');
      } else if (action === 'new-plan') {
        state.editPlan = { id: null }; state.planClassId = ''; state.view = 'tasks'; await render();
      } else if (action === 'cancel-task-edit') {
        state.editPlan = null; state.planClassId = ''; state.view = 'tasks'; await render();
      } else if (action === 'add-task-item') {
        const host = document.getElementById('task-items');
        const count = host.querySelectorAll('[data-task-item]').length;
        host.insertAdjacentHTML('beforeend', taskItemEditor({ title: '', deadline_time: '23:59', weekdays: [1,2,3,4,5,6,7] }, count));
      } else if (action === 'remove-task-item') {
        const list = document.querySelectorAll('[data-task-item]');
        if (list.length < 2) throw new Error('任务至少需要一个子打卡项目');
        button.closest('[data-task-item]').remove();
      } else if (action === 'edit-plan') {
        const ctx = await teamContext();
        state.editPlan = ctx.plans.find((p) => p.id === button.dataset.plan) || null;
        state.planClassId = state.editPlan && state.editPlan.class_id || '';
        state.view = 'tasks'; await render();
      } else if (action === 'task-action') {
        const verb = button.dataset.action, labels = { withdraw: '撤回', end: '结束', delete: '隐藏' };
        if (!window.confirm(`确定${labels[verb] || '处理'}这个任务吗？历史打卡和统计会保留。`)) return;
        await rpc('campus_task_action', { p_plan_id: button.dataset.plan, p_action: verb }); await render(); notify(`任务已${labels[verb] || '更新'}`);
      } else if (action === 'hide-team') {
        if (!window.confirm('删除团队后将停止新的打卡并从常规页面移除；历史任务、照片和统计会保留。确定删除吗？')) return;
        await rpc('campus_hide_team', { p_team_id: button.dataset.team }); await resolveIdentity(); state.view = 'teams'; await render(); notify('校园团队已隐藏，历史记录仍保留');
      } else if (action === 'revoke-invite') {
        if (!window.confirm('撤销后此邀请码不能继续注册，已经注册的账号不受影响。确定撤销吗？')) return;
        await rpc('campus_revoke_invite', { p_invite_id: button.dataset.id }); await render(); notify('邀请码已撤销');
      } else if (action === 'delete-invite') {
        if (!window.confirm('删除这条已撤销的邀请码记录？已经注册的账号和绑定关系会保留。')) return;
        await rpc('campus_delete_revoked_invite', { p_invite_id: button.dataset.id });
        await render();
        notify('已删除邀请码记录');
      } else if (action === 'admin-grant-team') {
        state.adminTeamId = button.dataset.team || '';
        state.adminLookup = null;
        state.adminGrantError = '';
        state.adminLeaderEmail = '';
        await render();
        const account = document.getElementById('admin_leader_account');
        if (account) account.focus();
        const box = document.getElementById('admin-authorize-leader');
        if (box) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else if (action === 'admin-member-visibility') {
        await rpc('campus_admin_set_member_visibility', { p_team_id: button.dataset.team, p_visible: button.dataset.visible === '1' });
        await render(); notify(button.dataset.visible === '1' ? '已允许学生查看老师和负责人' : '已恢复为只显示学生');
      } else if (action === 'admin-confirm-grant') {
        const pending = state.adminLookup;
        if (!pending) return;
        const finish = buttonBusy(button, '正在保存…');
        try {
          const expectedProfile = pending.lookup.profile ? pending.lookup.profile.id : null;
          const result = pending.mode === 'create'
            ? await rpc('campus_admin_create_team', {
              p_name: pending.name,
              p_leader_email: pending.lookup.email,
              p_expected_auth_uid: pending.lookup.auth_uid,
              p_expected_profile_id: expectedProfile,
              p_confirm_fingerprint: pending.lookup.fingerprint
            })
            : await rpc('campus_admin_authorize_leader', {
              p_team_id: pending.teamId,
              p_email: pending.lookup.email,
              p_expected_auth_uid: pending.lookup.auth_uid,
              p_expected_profile_id: expectedProfile,
              p_confirm_fingerprint: pending.lookup.fingerprint
            });
          const effect = pending.mode === 'create' ? (result.leader || {}) : result;
          const when = effect.mode === 'next_day'
            ? `将于上海时间 ${dateLabel(effect.effective_on)} 00:00 生效`
            : '已立即生效';
          state.adminLookup = null;
          state.adminTeamName = '';
          state.adminFirstLeader = '';
          state.adminLeaderEmail = '';
          await resolveIdentity();
          state.view = 'teams';
          await render();
          notify(pending.mode === 'create' ? `校园团队已创建，负责人${when}` : `负责人已授权，${when}`, 6500);
        } catch (error) {
          state.adminGrantError = errText(error);
          await render();
          notify(state.adminGrantError, 4500);
        } finally {
          finish();
        }
      } else if (action === 'admin-cancel-grant') {
        const had = Boolean(state.adminLookup);
        state.adminLookup = null;
        state.adminGrantError = '';
        await render();
        if (had) notify('已取消，未写入任何授权');
      } else if (action === 'export-report') await exportReport(state.reportClass || '');
      else if (action === 'export-missing') await exportMissing();
      else if (action === 'export-matrix') {
        const data = state.matrixExport;
        if (!data || !data.rows || data.rows.length < 2) throw new Error('还没有可导出的完成情况');
        const name = (data.title || '完成情况') + '-' + String(data.day || today()).replace(/-/g, '') + '.csv';
        downloadCsv(name, data.rows);
        notify(`已导出 ${data.rows.length - 1} 人的完成情况`);
      } else if (action === 'copy-matrix') {
        const data = state.matrixExport;
        if (!data || !data.text) throw new Error('还没有可复制的内容');
        try {
          if (!navigator.clipboard || !window.isSecureContext) throw new Error('clipboard_unavailable');
          await navigator.clipboard.writeText(data.text);
          notify('已复制，直接粘贴到微信或 Excel', 5000);
        } catch (_) {
          state.matrixText = data.text;
          await render();
          const box = document.querySelector('[data-matrix-text]');
          if (box) { box.focus(); box.select(); }
          notify('已展开文本，长按选择复制', 6000);
        }
      } else if (action === 'close-matrix-text') {
        state.matrixText = '';
        await render();
      }
      else if (action === 'apply-report') { const a = document.querySelector('[data-act="report-start"]'), b = document.querySelector('[data-act="report-end"]'), c = document.querySelector('[data-act="report-class"]'); state.reportStart = a && a.value || today(); state.reportEnd = b && b.value || today(); state.reportClass = c && c.value || ''; await render(); }
      else if (action === 'reset-report-range') { state.reportStart = today(); state.reportEnd = today(); await render(); }
      else if (action === 'open-checkin') { state.checkinItemId = button.dataset.item; state.checkinDate = button.dataset.date || today(); state.pendingPhotos = []; state.view = 'submit-photo'; await render(); }
      else if (action === 'complete-checkin') {
        const itemId = button.dataset.item;
        const day = button.dataset.date || today();
        if (!itemId) throw new Error('任务不存在');
        button.disabled = true;
        const res = await rpc('campus_submit_checkin', { p_task_item_id: itemId, p_checkin_date: day, p_photos: [] });
        await render();
        notify(res && res.state === 'late' ? '已补交（超时记录已保存）' : '已完成', 4000);
      }
      else if (action === 'cancel-checkin') { state.checkinItemId = null; state.pendingPhotos = []; state.view = 'dashboard'; await render(); }
      else if (action === 'submit-checkin') {
        const form = button.closest('form');
        if (form) form.requestSubmit();
      } else if (action === 'view-student-checkins') {
        state.studentFilter = button.dataset.profile;
        state.reportClass = '';
        state.view = 'reports'; await render();
      } else if (action === 'clear-student-filter') {
        state.studentFilter = '';
        await render();
      }
    } catch (error) {
      console.error('[campus click]', error);
      const msg = String((error && error.message) || error);
      if (state.systemAdmin && /not_system_admin|jwt expired|PGRST301|invalid jwt|401/i.test(msg)) {
        state.session = null; state.profile = null; state.systemAdmin = false; state.view = 'login';
        await render();
        notify('登录状态已失效，请重新登录', 6000);
        return;
      }
      notify(errText(error), 4500);
    }
  }

  async function onChange(event) {
    const target = event.target;
    if (target.matches('[data-act="photo-files"]')) {
      state.pendingPhotos = [...(target.files || [])].slice(0, 3);
      if ((target.files || []).length > 3) notify('最多选择 3 张图片，已保留前 3 张');
      await render();
    } else if (target.matches('[data-act="scope-change"]')) {
      updateScopeFields();
    } else if (target.matches('[data-act="plan-class"]')) {
      state.planClassId = target.value;
      updatePlanStudentOptions(true);
    } else if (target.matches('[data-act="invite-type"]')) {
      updateInviteFields();
    } else if (target.matches('[data-act="admin-team-select"]')) {
      state.adminTeamId = target.value;
      state.adminGrantError = '';
      adminClearPendingDom();
    } else if (target.matches('[data-act="invite-code"]')) {
      await lookupInvite(target.value);
    } else if (target.matches('[data-act="accounts-team"]')) {
      if (state.accountsBusy) return;
      const idx = Number(target.dataset.idx);
      const row = (state.accountsDraft || [])[idx];
      if (row && row.status !== 'done') { row.teamId = target.value || ''; row.note = ''; }
      await render();
    } else if (target.matches('[data-act="change-team"]')) {
      if (await switchTeam(target.value)) await render();
    } else if (target.matches('[data-act="select-class"]')) {
      state.selectedClass = target.value; await render();
    } else if (target.matches('[data-act="filter-date"]')) {
      state.filterDate = target.value || today(); await render();
    } else if (target.matches('[data-act="report-start"]')) state.reportStart = target.value;
    else if (target.matches('[data-act="report-end"]')) state.reportEnd = target.value;
    else if (target.matches('[data-act="report-class"]')) state.reportClass = target.value;
    else if (target.matches('#class_id')) {
      const classId = target.value;
      const context = state.team
        ? await rpc('campus_team_context', { p_team_id: state.team.id, p_date: state.filterDate || today() })
        : { members: [] };
      const ids = new Set((context.members || []).filter((m) => m.class_id === classId).map((m) => m.profile_id));
      document.querySelectorAll('[name="student_ids"]').forEach((x) => { x.checked = x.checked && ids.has(x.value); x.closest('label').classList.toggle('hidden', !ids.has(x.value)); });
    }
  }

  async function onClickSafe(event) {
    await onAction(event);
  }

  app.addEventListener('click', onClickSafe);
  app.addEventListener('submit', handleSubmit);
  app.addEventListener('change', (event) => { onChange(event).catch((error) => notify(errText(error))); });
  app.addEventListener('input', (event) => {
    const target = event.target;
    if (target.matches('[data-act="report-start"]')) state.reportStart = target.value;
    if (target.matches('[data-act="report-end"]')) state.reportEnd = target.value;
    if (target.id === 'admin_team_name') { state.adminTeamName = target.value; adminClearPendingDom(); }
    if (target.id === 'admin_first_leader') { state.adminFirstLeader = target.value; adminClearPendingDom(); }
    if (target.id === 'admin_leader_account') { state.adminLeaderEmail = target.value; adminClearPendingDom(); }
    if (target.id === 'account-names') state.accountsInput = target.value;
  });
  app.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const menu = app.querySelector('.account-menu[open]');
    if (menu) { menu.open = false; menu.querySelector('summary').focus(); }
  });
  boot();
})();
