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
  const state = {
    session: null, profile: null, systemAdmin: false, memberships: [], teams: [], team: null,
    view: 'dashboard', busy: false, error: '', searchTeam: null, searchClass: null,
    editPlan: null, planClassId: '', planItems: [], pendingPhotos: [], pendingFullName: '', recoveryEmail: '', recoverySent: false, reportStart: today(), reportEnd: today(),
    filterDate: today(), studentFilter: ''
  };

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function today() { return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }); }
  function timeLabel(value) { return String(value || '').slice(0, 5); }
  function dateLabel(value) { return value ? new Date(value + 'T00:00:00+08:00').toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric' }) : '—'; }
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
      not_system_admin: '当前账号没有系统管理员权限'
    };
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
  function input(name, label, value, opts) {
    const o = opts || {};
    return `<div class="field ${o.full ? 'full' : ''}"><label for="${esc(name)}">${esc(label)}</label><input class="input" id="${esc(name)}" name="${esc(name)}" type="${esc(o.type || 'text')}" ${o.autocomplete ? `autocomplete="${esc(o.autocomplete)}"` : ''} value="${esc(value || '')}" ${o.required ? 'required' : ''} ${o.readonly ? 'readonly' : ''} ${o.placeholder ? `placeholder="${esc(o.placeholder)}"` : ''} ${o.min ? `min="${esc(o.min)}"` : ''} ${o.max ? `max="${esc(o.max)}"` : ''}></div>`;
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
    const [profiles, admins] = await Promise.all([
      query(cloud.database.from('campus_profiles').select('*').eq('auth_uid', user.id).limit(1)),
      query(cloud.database.from('campus_system_admins').select('auth_uid').eq('auth_uid', user.id).limit(1))
    ]);
    state.profile = profiles[0] || null;
    state.systemAdmin = admins.length > 0;
    if (state.profile && state.profile.active) await loadMemberships();
    if (state.systemAdmin) await loadAllVisibleTeams();
    if (!state.systemAdmin && !state.profile) state.view = 'unregistered';
  }
  async function loadMemberships() {
    if (!state.profile) return;
    state.memberships = await readAll(() => cloud.database.from('campus_team_members').select('team_id,role,active').eq('profile_id', state.profile.id).eq('active', true).order('id'));
    const ids = [...new Set(state.memberships.map((m) => m.team_id))];
    state.teams = ids.length ? await readByIds('campus_teams', '*', 'id', ids, (q) => q.eq('hidden', false), [['id']]) : [];
    state.teams.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN') || String(a.id).localeCompare(String(b.id)));
    const last = safeGet(teamStorageKey());
    state.team = state.teams.find((t) => t.id === last) || state.teams[0] || null;
  }
  async function loadAllVisibleTeams() {
    state.teams = await readAll(() => cloud.database.from('campus_teams').select('*').order('created_at', { ascending: false }).order('id'));
    state.teams.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0) || String(a.id).localeCompare(String(b.id)));
    const key = teamStorageKey();
    const last = key ? safeGet(key) : '';
    state.team = state.teams.find((t) => t.id === last) || state.teams[0] || null;
    if (key && state.team) safeSet(key, state.team.id);
  }
  function safeGet(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
  function safeSet(key, value) { try { localStorage.setItem(key, value); } catch (_) { /* session remains usable */ } }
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
    } catch (error) {
      console.error('[campus boot]', error);
      state.view = 'login';
      await render();
      notify(errText(error));
    }
  }

  function authFrame(title, subtitle, content) {
    app.innerHTML = `<section class="auth-shell"><div class="auth-card"><div class="brand-row"><div class="brand"><span class="brand-icon">小</span><span>小事打卡<small class="brand-sub"> · 校园团队版</small></span></div><span class="pill">校园打卡</span></div><h1>${title}</h1><p class="auth-sub">${subtitle}</p>${content}</div></section>`;
  }
  function renderLogin() {
    authFrame('登录', '使用邮箱和密码进入校园团队', `<form data-form="login">${input('email', '账号 / 邮箱', '', { type: 'email', autocomplete: 'username', required: true, placeholder: 'name@example.com' })}${passwordInput('password', '密码')}<div class="error">${esc(state.error)}</div>${primaryButton('登录', 'login', 'btn-block')}<div class="auth-links"><button class="btn-link" type="button" data-act="show-forgot">忘记密码</button><button class="btn-link" type="button" data-act="show-register">注册账号</button></div><p class="help" style="margin-top:20px">学生、老师和校园团队负责人使用管理员发放的邀请码注册。</p><div class="legacy-entry"><a class="btn-link" href="legacy.html">进入旧版小事打卡</a></div></form>`);
  }
  function renderRegister() {
    authFrame('创建账号', '填写姓名、邮箱和管理员发放的邀请码', `<form data-form="register">${input('full_name', '请输入姓名', '', { required: true, max: 80, placeholder: '真实姓名或常用姓名' })}${input('email', '输入邮箱', '', { type: 'email', autocomplete: 'email', required: true, placeholder: 'name@example.com' })}${passwordInput('password', '设置密码')}${passwordInput('confirm_password', '再次确认密码')} ${input('invite_code', '输入邀请码', '', { required: true, placeholder: '学生 / 教师 / 团队负责人邀请码' })}<div class="error">${esc(state.error)}</div>${primaryButton('注册并登录', 'register', 'btn-block')}<div class="auth-links"><span></span><button class="btn-link" type="button" data-act="show-login">返回登录</button></div><p class="help">教师邀请码会绑定对应校园团队；学生注册后再搜索团队代号。</p><p class="help auth-register-note">如果邀请码无效，邮箱账号仍可能已经创建。请返回登录，用同一邮箱和密码继续完成邀请码登记。</p></form>`);
  }
  function renderForgot() {
    if (!state.recoverySent) {
      authFrame('找回密码', '验证码将发送到你的注册邮箱', `<form data-form="forgot-send">${input('email', '输入邮箱', state.recoveryEmail, { type: 'email', autocomplete: 'email', required: true, placeholder: 'name@example.com' })}<div class="error">${esc(state.error)}</div>${primaryButton('发送验证码', 'send-recovery', 'btn-block')}<div class="auth-links"><span></span><button class="btn-link" type="button" data-act="show-login">返回登录</button></div></form>`);
      return;
    }
    authFrame('找回密码', '输入邮件里的验证码，并设置新密码', `<form data-form="forgot-verify">${input('email', '输入邮箱', state.recoveryEmail, { type: 'email', autocomplete: 'email', required: true, readonly: true })}<div class="field"><label for="recovery_token">验证码</label><div class="otp-wrap"><input class="input" id="recovery_token" name="token" inputmode="numeric" autocomplete="one-time-code" required placeholder="输入验证码"><button class="btn" type="button" data-act="resend-recovery">重新发送</button></div></div>${passwordInput('new_password', '输入新的密码')}${passwordInput('confirm_password', '再次确认密码')}<div class="error">${esc(state.error)}</div>${primaryButton('确认', 'verify-recovery', 'btn-block')}<div class="auth-links"><button class="btn-link" type="button" data-act="change-recovery-email">更换邮箱</button><button class="btn-link" type="button" data-act="show-login">返回登录</button></div></form>`);
  }
  function renderUnregistered() {
    authFrame('完成校园版登记', '账号已创建，但尚未绑定校园角色。请使用管理员发放的邀请码完成登记。', `<form data-form="register-existing">${input('full_name', '姓名', state.pendingFullName || (state.session && state.session.user_metadata && state.session.user_metadata.full_name), { required: true, max: 80 })}${input('invite_code', '邀请码', '', { required: true, placeholder: '输入管理员发放的邀请码' })}<div class="error">${esc(state.error)}</div>${primaryButton('绑定校园身份', 'complete-registration', 'btn-block')}<p class="help auth-register-note">如果之前的邀请码无效，请使用这个邮箱和密码登录后继续；也可以直接在此输入新的有效邀请码。</p><div class="auth-links"><span></span><button class="btn-link" type="button" data-act="logout">退出登录</button></div></form>`);
  }

  function navItems() {
    if (state.systemAdmin) return [['invites', '邀请码管理'], ['teams', '校园团队'], ['reports', '打卡统计']];
    const role = state.profile && state.profile.account_type;
    if (role === 'student') return [['dashboard', '团队打卡'], ['join', '搜索加入'], ['photos', '打卡图片']];
    if (role === 'teacher') return [['dashboard', '团队总览'], ['classes', '班级打卡'], ['tasks', '任务管理'], ['teams', '我的团队'], ['reports', '统计导出']];
    return [['dashboard', '团队打卡'], ['tasks', '布置任务'], ['teams', '团队设置'], ['reports', '统计导出']];
  }
  function roleText(role) { return ({ student: '学生', teacher: '老师', team_leader: '校园团队负责人' })[role] || (state.systemAdmin ? '系统管理员' : '校园成员'); }
  function appShell(body) {
    const name = state.profile ? state.profile.display_name : (state.session && state.session.email) || '管理员';
    const choices = state.teams || [];
    const showTeam = state.systemAdmin ? choices.length > 0 : choices.length > 1;
    const teamControl = showTeam ? `<select class="select team-select" data-act="change-team" aria-label="切换校园团队">${choices.map((t) => `<option value="${t.id}" ${state.team && t.id === state.team.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>` : (state.team ? `<span class="pill">${esc(state.team.name)} · ${esc(state.team.team_code)}</span>` : '');
    const role = state.systemAdmin && !state.profile ? '系统管理员' : roleText(state.profile && state.profile.account_type);
    const nav = navItems().map(([id, text]) => `<button type="button" class="nav-item ${state.view === id ? 'active' : ''}" data-act="navigate" data-view="${id}">${text}</button>`).join('');
    return `<div class="app-shell"><header class="topbar"><div class="brand"><span class="brand-icon">小</span><span>小事打卡<small class="brand-sub"> · 校园团队版</small></span></div><div class="topbar-actions">${teamControl}<div class="identity"><span class="avatar">${esc(String(name).slice(0, 1))}</span><span>${esc(name)} · ${esc(role)}</span></div><button class="btn btn-sm" type="button" data-act="logout">退出</button></div></header><div class="layout"><aside class="side-nav">${nav}</aside><section class="content">${body}</section></div><nav class="mobile-nav">${nav}</nav></div>`;
  }

  async function render() {
    state.error = '';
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
      else if (state.view === 'dashboard') body = await renderDashboard();
      else if (state.view === 'join') body = await renderJoin();
      else if (state.view === 'photos') body = await renderPhotos();
      else if (state.view === 'teams') body = await renderTeams();
      else if (state.view === 'classes') body = await renderClasses();
      else if (state.view === 'tasks') body = await renderTasks();
      else if (state.view === 'reports') body = await renderReports();
      else body = await renderDashboard();
    } catch (error) {
      console.error('[campus render]', error);
      body = `<div class="card"><h2>读取失败</h2><p class="inline-error">${esc(errText(error))}</p><button class="btn" type="button" data-act="refresh">重试</button></div>`;
    }
    app.innerHTML = appShell(body);
  }

  function selectTeamBanner(title, subtitle) {
    if (!state.team) {
      if (state.systemAdmin) {
        return `${pageHead(title, subtitle || '')}<div class="card"><div class="empty">当前没有可查看的校园团队。${state.teams.length ? '请在上方选择要查看的团队。' : '系统管理员不创建团队；请用负责人邀请码开通团队后再查看统计。'}</div><div style="margin-top:12px"><button class="btn btn-primary" data-act="navigate" data-view="teams">管理校园团队</button></div></div>`;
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
    const [members, classes, plans, checkins] = await Promise.all([
      readAll(() => cloud.database.from('campus_team_members').select('*').eq('team_id', team.id).eq('active', true).order('id')),
      readAll(() => cloud.database.from('campus_classes').select('*').eq('team_id', team.id).eq('active', true).order('name').order('id')),
      readAll(() => cloud.database.from('campus_task_plans').select('*').eq('team_id', team.id).order('created_at', { ascending: false }).order('id')),
      readAll(() => cloud.database.from('campus_checkins').select('*').eq('team_id', team.id).gte('checkin_date', start).lte('checkin_date', day).order('submitted_at', { ascending: false }).order('id'))
    ]);
    const profiles = await readByIds('campus_profiles', 'id,display_name,account_type', 'id', members.map((m) => m.profile_id), null, [['id']]);
    const classMembers = await readByIds('campus_class_members', '*', 'class_id', classes.map((c) => c.id), (q) => q.eq('active', true), [['class_id'], ['profile_id']]);
    const plansShown = state.profile && state.profile.account_type === 'student' ? plans.filter((p) => p.state === 'active') : plans;
    const allItems = await readByIds('campus_task_items', '*', 'task_plan_id', plansShown.map((p) => p.id), null, [['task_plan_id'], ['position'], ['id']]);
    const items = allItems.filter((item) => item.active);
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
    return { team, day, members, classes, plans: plansShown, items, allItems, checkins, profiles, classMembers, photos, photoByCheckin, profileById, memberById, classById, planById, itemsByPlan, checkinByKey };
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
  async function currentExpected(ctx) {
    const weekday = isoWeekday(ctx.day), plans = ctx.plans.filter((p) => p.state === 'active' && p.starts_on <= ctx.day);
    let expected = 0, done = 0;
    const rows = [];
    const assignments = await recipientsForPlans(ctx, plans);
    for (const { plan, recipients } of assignments) {
      const its = ctx.itemsByPlan[plan.id] || [];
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
    return `<header class="page-head"><div><h1>${esc(title)}</h1><p>${esc(subtitle || '')}</p></div><div class="page-actions">${actions || ''}</div></header>`;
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

  async function renderDashboard() {
    const role = state.profile && state.profile.account_type;
    if (state.systemAdmin && !state.profile) return `<div class="card"><h2>系统管理员</h2><p class="help">管理员账号可管理三类邀请码和校园团队。</p><button class="btn btn-primary" data-act="navigate" data-view="invites">打开邀请码管理</button></div>`;
    if (role === 'team_leader' && !state.team) return `${pageHead('校园团队负责人', '创建并管理一个在用校园团队')}<div class="card"><form data-form="create-team">${input('team_name', '校园团队名称', '', { required: true, max: 80, placeholder: '例如：海棠校园团队' })}${primaryButton('创建校园团队', 'create-team')}</form></div>`;
    const empty = selectTeamBanner(role === 'student' ? '校园团队打卡' : '校园团队总览', '查看任务进度、成员完成情况和图片打卡');
    if (empty) return empty;
    const ctx = await teamContext();
    if (!ctx) return `<div class="card"><div class="empty">当前没有可查看的校园团队。</div></div>`;
    const progress = await currentExpected(ctx);
    const students = ctx.members.filter((m) => m.role === 'student');
    if (role === 'student') {
      const myPlans = ctx.plans.filter((p) => p.state === 'active' && p.starts_on <= ctx.day);
      const myItems = ctx.items.filter((it) => myPlans.some((p) => p.id === it.task_plan_id) && (it.weekdays || []).includes(isoWeekday(ctx.day)));
      const myChecks = ctx.checkins.filter((c) => c.profile_id === state.profile.id && c.checkin_date === ctx.day);
      const cards = myItems.map((item) => {
        const plan = ctx.planById[item.task_plan_id];
        const done = ctx.checkinByKey[`${item.id}:${state.profile.id}:${ctx.day}`];
        return `<div class="task-item-row"><div><strong>${esc(item.title)}</strong><div class="task-meta">${esc(plan && plan.title)} · ${esc(timeLabel(item.deadline_time))} 截止 · 周${(item.weekdays || []).map((n) => WEEK[n - 1]).join('、')}</div></div>${done ? `<span class="pill ${done.state === 'late' ? 'pill-warn' : ''}">${done.state === 'late' ? '补交 ' + fmtDuration(done.late_seconds) : '已打卡'}</span>` : `<button class="btn btn-sm btn-primary" data-act="open-checkin" data-item="${item.id}">上传图片</button>`}</div>`;
      }).join('');
      return `${pageHead(ctx.team.name, `团队代号 ${ctx.team.team_code} · ${ctx.day}`, `<button class="btn" data-act="navigate" data-view="join">搜索团队 / 班级</button>`)}${statsCards([{ value: students.length, label: '团队学生' }, { value: `${progress.done} / ${progress.expected}`, label: '今日完成项' }, { value: pct(progress.done, progress.expected), label: '团队完成率' }, { value: students.length - new Set(myChecks.map((c) => c.profile_id)).size, label: '今日未完成学生' }])}<div class="grid-2"><section class="card"><div class="card-head"><h2>分配给我的任务</h2><span class="pill">图片打卡</span></div>${myItems.length ? cards : '<div class="empty">今天没有需要打卡的任务。</div>'}</section><section class="card"><div class="card-head"><h2>团队动态</h2><span class="subtle">团队内学生可见</span></div>${renderRecentCheckins(ctx, 5)}</section></div>`;
    }
    const roleLabel = role === 'teacher' ? '老师' : '校园团队负责人';
    const planRows = progress.rows.map((r) => `<tr><td><strong>${esc(r.plan.title)}</strong><div class="subtle">${(r.items || []).length} 项子打卡</div></td><td>${esc(planScopeName(r.plan, ctx))}</td><td>${r.expected}</td><td>${r.done}</td><td>${r.missing}</td><td>${progressBar(r.done, r.expected)}</td><td><button class="btn btn-sm" data-act="navigate" data-view="reports">查看统计</button></td></tr>`).join('');
    const missingRows = await missingToday(ctx, 6);
    return `${pageHead(ctx.team.name, `${roleLabel} · 团队代号 ${ctx.team.team_code} · ${ctx.day}`, `<button class="btn" data-act="export-missing">导出未打卡名单</button><button class="btn btn-primary" data-act="navigate" data-view="tasks">布置任务</button>`)}${statsCards([{ value: students.length, label: '团队学生' }, { value: `${progress.done} / ${progress.expected}`, label: '今日完成项' }, { value: pct(progress.done, progress.expected), label: '完成率' }, { value: progress.rows.reduce((n, r) => n + r.missing, 0), label: '待完成项' }])}<section class="card"><div class="card-head"><h2>各模块任务进度</h2><div class="filters"><label class="subtle" for="dashboard-date">统计日期</label><input class="input" id="dashboard-date" type="date" value="${esc(ctx.day)}" data-act="filter-date"></div></div><div class="table-wrap"><table class="table"><thead><tr><th>任务模块</th><th>布置范围</th><th>应完成</th><th>已完成</th><th>待完成</th><th>完成率</th><th>操作</th></tr></thead><tbody>${planRows || '<tr><td colspan="7"><div class="empty">目前没有生效中的任务。可从“布置任务”创建。</div></td></tr>'}</tbody></table></div></section><div class="grid-2" style="margin-top:12px"><section class="card"><div class="card-head"><h2>未打卡成员</h2><button class="btn btn-sm" data-act="export-missing">导出 CSV</button></div>${missingRows}</section><section class="card"><div class="card-head"><h2>团队信息</h2><button class="btn btn-sm" data-act="copy" data-copy="${esc(ctx.team.team_code)}">复制代号</button></div><div class="code">${esc(ctx.team.team_code)}</div><p class="help">学生在“搜索加入”页面输入此代号后加入校园团队。老师可以同时绑定多个团队。</p></section></div>`;
  }
  async function missingToday(ctx, limit) {
    const weekday = isoWeekday(ctx.day), missing = [];
    for (const plan of ctx.plans.filter((p) => p.state === 'active' && p.starts_on <= ctx.day)) {
      const items = (ctx.itemsByPlan[plan.id] || []).filter((i) => (i.weekdays || []).includes(weekday));
      const recipients = await recipientsForPlan(ctx, plan);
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
      return `<div class="member-row"><span><strong>${esc(profile ? profile.display_name : '学生')}</strong><small class="subtle"> · ${esc(cl ? cl.name : '未分班')}</small></span><span class="pill pill-muted">${esc(x.items.map((i) => i.title).join('、'))}</span></div>`;
    }).join('') + (missing.length > (limit || 30) ? `<p class="help">还有 ${missing.length - (limit || 30)} 条，使用导出查看完整名单。</p>` : '');
  }
  function renderRecentCheckins(ctx, max) {
    const recents = ctx.checkins.filter((c) => ctx.photoByCheckin[c.id] && ctx.photoByCheckin[c.id].length).slice(0, max || 12);
    if (!recents.length) return '<div class="empty">还没有图片打卡。</div>';
    return `<div class="photo-grid">${recents.flatMap((c) => (ctx.photoByCheckin[c.id] || []).slice(0, 1).map((p) => {
      const profile = ctx.profileById[c.profile_id];
      return `<figure class="photo-card"><img loading="lazy" src="${esc(p.url)}" alt="${esc(profile ? profile.display_name : '成员')} 的打卡图片"><figcaption>${esc(profile ? profile.display_name : '成员')} · ${esc(c.task_title)} · ${c.state === 'late' ? '补交 ' + fmtDuration(c.late_seconds) : '按时'}</figcaption></figure>`;
    })).join('')}</div>`;
  }

  async function renderJoin() {
    const role = state.profile && state.profile.account_type;
    if (role !== 'student') return `${pageHead('我的校园团队', '老师通过管理员邀请码绑定团队；负责人创建一个在用团队。')}<div class="card"><div class="empty">${role === 'teacher' ? '如需加入更多团队，请联系管理员获取该团队的教师邀请码。' : '当前账号不需要通过团队代号加入。'}${role === 'teacher' ? `<form data-form="join-teacher" style="margin:14px auto;max-width:440px"><input class="input" name="invite_code" required placeholder="输入教师邀请码"><button class="btn btn-primary" type="submit" data-act="form-submit">加入团队</button></form>` : ''}</div></div>`;
    const active = state.team ? '已加入 ' + state.team.name : '尚未加入校园团队';
    const teamResult = state.searchTeam ? `<div class="member-row"><span><strong>${esc(state.searchTeam.team_name)}</strong><small class="subtle">代号 ${esc(state.searchTeam.team_code)}</small></span><button class="btn btn-sm btn-primary" data-act="join-team" data-code="${esc(state.searchTeam.team_code)}">加入团队</button></div>` : '';
    const classResult = state.searchClass ? `<div class="member-row"><span><strong>${esc(state.searchClass.class_name)}</strong><small class="subtle">班级代号 ${esc(state.searchClass.class_code)}</small></span><button class="btn btn-sm btn-primary" data-act="join-class" data-code="${esc(state.searchClass.class_code)}">加入班级</button></div>` : '';
    return `${pageHead('搜索校园团队和班级', active)}<div class="grid-2"><section class="card"><div class="card-head"><h2>按校园团队代号搜索</h2><span class="pill">一个团队</span></div><form data-form="search-team" class="btn-row"><input class="input" name="code" required maxlength="32" placeholder="输入 32 位团队代号"><button class="btn btn-primary" type="submit" data-act="form-submit">搜索团队</button></form>${teamResult}<p class="help">学生加入一个校园团队后，可以查看该团队学生的打卡图片。</p></section><section class="card"><div class="card-head"><h2>按班级代号搜索</h2><span class="pill">一个班级</span></div><form data-form="search-class" class="btn-row"><input class="input" name="code" required maxlength="32" placeholder="输入 32 位班级代号"><button class="btn btn-primary" type="submit" data-act="form-submit">搜索班级</button></form>${classResult}<p class="help">加入班级前，需要先加入该班级所在的校园团队。每次加入新班级会替换当前班级。</p></section></div>`;
  }
  async function renderPhotos() {
    if (!state.team) return selectTeamBanner('团队图片', '查看团队成员公开的图片打卡');
    const ctx = await teamContext();
    const cards = renderRecentCheckins(ctx, 100);
    return `${pageHead('团队图片', `${ctx.team.name} · 图片仅对本团队成员开放`)}<section class="card">${cards}</section>`;
  }

  async function renderTeams() {
    const role = state.profile && state.profile.account_type;
    if (state.systemAdmin) {
      const invites = await readAll(() => cloud.database.from('campus_invite_codes').select('*').order('created_at', { ascending: false }).order('id'));
      const rows = state.teams.map((team) => `<tr><td><strong>${esc(team.name)}</strong><div class="subtle">负责人资料 ID ${esc(team.leader_profile_id)}</div></td><td><span class="code">${esc(team.team_code)}</span></td><td>${team.hidden ? '<span class="pill pill-muted">已隐藏</span>' : '<span class="pill">使用中</span>'}</td><td><button class="btn btn-sm" data-act="view-team-report" data-team="${team.id}">查看统计</button></td></tr>`).join('');
      const inviteRows = invites.map((invite) => {
        const team = state.teams.find((x) => x.id === invite.team_id);
        return `<tr><td><span class="code">${esc(invite.code)}</span></td><td>${esc(roleText(invite.invite_type))}</td><td>${esc(team ? team.name : invite.invite_type === 'student' ? '注册后加入团队' : '创建团队资格')}</td><td>${invite.used_count} / ${invite.max_uses}</td><td>${invite.revoked_at ? '<span class="pill pill-muted">已撤销</span>' : invite.expires_at && invite.expires_at <= new Date().toISOString() ? '<span class="pill pill-warn">已过期</span>' : invite.used_count >= invite.max_uses ? '<span class="pill pill-muted">名额已用完</span>' : '<span class="pill">有效</span>'}</td><td>${!invite.revoked_at && invite.used_count < invite.max_uses ? `<button class="btn btn-sm btn-danger" data-act="revoke-invite" data-id="${invite.id}">撤销</button>` : ''}</td></tr>`;
      }).join('');
      return `${pageHead('校园团队管理', '查看团队状态、邀请码用量和管理员操作')}${statsCards([{ value: state.teams.filter((t) => !t.hidden).length, label: '在用团队' }, { value: state.teams.filter((t) => t.hidden).length, label: '隐藏团队' }, { value: invites.filter((i) => !i.revoked_at).length, label: '有效邀请码' }, { value: invites.reduce((n, i) => n + Math.max(0, i.max_uses - i.used_count), 0), label: '可注册名额' }])}<section class="card"><div class="card-head"><h2>校园团队</h2></div><div class="table-wrap"><table class="table"><thead><tr><th>团队</th><th>团队代号</th><th>状态</th><th>查看</th></tr></thead><tbody>${rows || '<tr><td colspan="4"><div class="empty">尚无校园团队。</div></td></tr>'}</tbody></table></div><p class="help">负责人删除团队只会隐藏历史数据；本版不提供永久删除入口，隐藏后的历史任务和统计继续保留。</p></section><section class="card"><div class="card-head"><h2>邀请码使用情况</h2><button class="btn btn-sm" data-act="navigate" data-view="invites">邀请码管理</button></div><div class="table-wrap"><table class="table"><thead><tr><th>邀请码</th><th>类型</th><th>绑定范围</th><th>已用 / 上限</th><th>状态</th><th>操作</th></tr></thead><tbody>${inviteRows || '<tr><td colspan="6"><div class="empty">还没有邀请码。</div></td></tr>'}</tbody></table></div></section>`;
    }
    if (role === 'team_leader' && !state.team) return `${pageHead('创建校园团队', '每名负责人同时只能管理一个在用团队')}<section class="card"><form data-form="create-team">${input('team_name', '校园团队名称', '', { required: true, max: 80, placeholder: '例如：海棠校园团队' })}${primaryButton('创建校园团队', 'create-team', 'btn-block')}</form></section>`;
    const title = role === 'teacher' ? '我的校园团队' : '团队设置';
    const ctx = state.team ? await teamContext() : null;
    const memberships = state.memberships.map((m) => {
      const team = state.teams.find((t) => t.id === m.team_id);
      return team ? `<div class="member-row"><span><strong>${esc(team.name)}</strong><small class="subtle">${esc(team.team_code)} · ${esc(roleText(m.role))}</small></span>${state.team && team.id === state.team.id ? '<span class="pill">当前团队</span>' : `<button class="btn btn-sm" data-act="choose-team" data-team="${team.id}">切换到此团队</button>`}</div>` : '';
    }).join('');
    const teacherJoin = role === 'teacher' ? `<section class="card"><div class="card-head"><h2>通过教师邀请码加入团队</h2></div><form data-form="join-teacher" class="btn-row"><input class="input" name="invite_code" required placeholder="管理员发放的教师邀请码"><button class="btn btn-primary" type="submit" data-act="form-submit">加入团队</button></form><p class="help">同一老师可绑定多个团队；每个邀请码关联一个校园团队。</p></section>` : '';
    const codeBlock = ctx ? `<section class="card"><div class="card-head"><h2>校园团队代号</h2><button class="btn btn-sm" data-act="copy" data-copy="${esc(ctx.team.team_code)}">复制</button></div><div class="code">${esc(ctx.team.team_code)}</div><p class="help">学生使用团队代号搜索并加入团队。</p></section>` : '';
    const hideBlock = role === 'team_leader' && ctx ? `<section class="card"><div class="card-head"><h2>删除校园团队</h2><span class="pill pill-warn">保留历史记录</span></div><p class="help">删除后，团队会停止接受打卡并从常规页面移除；原任务、照片和统计会保留。</p><button class="btn btn-danger" data-act="hide-team" data-team="${ctx.team.id}">删除校园团队</button></section>` : '';
    return `${pageHead(title, role === 'teacher' ? '你可以绑定多个校园团队，每个团队可由多名老师共同管理。' : '团队资料和历史记录')}<section class="card"><div class="card-head"><h2>已绑定的团队</h2>${role === 'team_leader' && !ctx ? '' : ''}</div>${memberships || '<div class="empty">还没有绑定团队。</div>'}</section>${teacherJoin}${codeBlock}${hideBlock}`;
  }

  async function renderClasses() {
    const empty = selectTeamBanner('班级打卡', '查看班级进度、成员及图片提交');
    if (empty) return empty;
    const ctx = await teamContext();
    const membersByClass = {};
    ctx.classMembers.forEach((m) => (membersByClass[m.class_id] = (membersByClass[m.class_id] || 0) + 1));
    const classOptions = ctx.classes.map((c) => `<option value="${c.id}" ${state.selectedClass === c.id ? 'selected' : ''}>${esc(c.name)} · ${esc(c.class_code)}</option>`).join('');
    const selected = ctx.classes.find((c) => c.id === state.selectedClass) || ctx.classes[0];
    const classRows = ctx.classes.map((c) => `<tr><td><strong>${esc(c.name)}</strong></td><td><span class="code">${esc(c.class_code)}</span></td><td>${membersByClass[c.id] || 0}</td><td><button class="btn btn-sm" data-act="copy" data-copy="${esc(c.class_code)}">复制代号</button></td></tr>`).join('');
    if (!selected) return `${pageHead('班级打卡', `${ctx.team.name} · 团队代号 ${ctx.team.team_code}`)}<section class="card"><div class="empty">当前团队还没有班级。${state.profile.account_type === 'teacher' ? '可以先创建班级。' : '请让老师创建班级。'}</div></section>${state.profile.account_type === 'teacher' ? classCreateForm(ctx.team.id) : ''}`;
    const currentPlans = ctx.plans.filter((plan) => plan.state === 'active' && plan.starts_on <= ctx.day);
    const currentAssignments = await recipientsForPlans(ctx, currentPlans);
    const classRowsMembers = ctx.classMembers.filter((m) => m.class_id === selected.id).map((m) => {
      const p = ctx.profileById[m.profile_id];
      const assigned = currentAssignments.filter(({ recipients }) => recipients.some((recipient) => recipient.profile_id === m.profile_id)).map(({ plan }) => plan);
      const done = assigned.reduce((n, plan) => n + (ctx.itemsByPlan[plan.id] || []).filter((i) => (i.weekdays || []).includes(isoWeekday(ctx.day)) && ctx.checkinByKey[`${i.id}:${m.profile_id}:${ctx.day}`]).length, 0);
      const expected = assigned.reduce((n, plan) => n + (ctx.itemsByPlan[plan.id] || []).filter((i) => (i.weekdays || []).includes(isoWeekday(ctx.day))).length, 0);
      return `<tr><td><strong>${esc(p ? p.display_name : '学生')}</strong></td><td>${expected ? `${done} / ${expected}` : '—'}</td><td>${expected ? pct(done, expected) : '—'}</td><td><button class="btn btn-sm" data-act="view-student-checkins" data-profile="${m.profile_id}">查看打卡</button></td></tr>`;
    }).join('');
    const dayProgress = ctx.checkins.filter((c) => c.checkin_date === ctx.day && ctx.classMembers.some((cm) => cm.class_id === selected.id && cm.profile_id === c.profile_id));
    return `${pageHead('班级打卡', `${ctx.team.name} · 团队代号 ${ctx.team.team_code}`, `<button class="btn" data-act="export-class" data-class="${selected.id}">导出班级统计</button><button class="btn btn-primary" data-act="navigate" data-view="tasks">布置班级任务</button>`)}<div class="filters"><label class="subtle" for="class-select">班级</label><select id="class-select" class="select" data-act="select-class">${classOptions}</select><input class="input" type="date" value="${esc(ctx.day)}" data-act="filter-date"></div>${statsCards([{ value: membersByClass[selected.id] || 0, label: '班级学生' }, { value: dayProgress.length, label: '今日打卡项' }, { value: ctx.classes.length, label: '团队班级数' }, { value: selected.class_code, label: '班级代号' }])}<section class="card"><div class="card-head"><h2>学生打卡明细</h2><span class="subtle">老师可查看本团队学生图片</span></div><div class="table-wrap"><table class="table"><thead><tr><th>学生</th><th>今日完成</th><th>完成率</th><th>操作</th></tr></thead><tbody>${classRowsMembers || '<tr><td colspan="4"><div class="empty">班级中还没有学生。</div></td></tr>'}</tbody></table></div></section><section class="card"><div class="card-head"><h2>班级管理</h2><span class="pill">${ctx.classes.length} 个班级</span></div><div class="table-wrap"><table class="table"><thead><tr><th>班级</th><th>班级代号</th><th>人数</th><th>操作</th></tr></thead><tbody>${classRows}</tbody></table></div></section>${state.profile.account_type === 'teacher' ? classCreateForm(ctx.team.id) : ''}`;
  }
  function classCreateForm(teamId) {
    return `<section class="card"><div class="card-head"><h2>创建班级</h2></div><form data-form="create-class" class="btn-row"><input type="hidden" name="team_id" value="${teamId}"><input class="input" name="class_name" required maxlength="80" placeholder="输入班级名称"><button class="btn btn-primary" type="submit" data-act="form-submit">创建班级并生成代号</button></form></section>`;
  }

  async function renderTasks() {
    const role = state.profile && state.profile.account_type;
    if (role === 'student') return `${pageHead('我的任务', '今天需要完成的图片打卡')}<button class="btn btn-primary" data-act="navigate" data-view="dashboard">返回团队打卡</button>`;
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
      return `${pageHead(plan ? '编辑任务' : '布置打卡任务', `${ctx.team.name} · 支持模块和单项任务`, '<button class="btn" data-act="cancel-task-edit">返回任务列表</button>')}<form data-form="task-plan" data-plan="${plan ? plan.id : ''}"><section class="card"><div class="form-grid">${input('plan_title', '任务名称', plan ? plan.title : '', { required: true, max: 120, placeholder: '例如：助教拉练' })}<div class="field"><label for="plan_scope">布置对象</label><select id="plan_scope" name="scope" class="select" data-act="scope-change"><option value="team" ${!plan || plan.scope === 'team' ? 'selected' : ''}>全校园团队</option><option value="class" ${plan && plan.scope === 'class' ? 'selected' : ''}>一个班级</option><option value="selected_students" ${plan && plan.scope === 'selected_students' ? 'selected' : ''}>班级中的指定学生</option></select></div><div class="field scope-class ${plan && plan.scope !== 'team' ? '' : 'hidden'}"><label for="class_id">班级</label><select class="select" id="class_id" name="class_id" data-act="plan-class" ${plan && plan.scope !== 'team' ? 'required' : ''}><option value="">选择班级</option>${classes}</select></div><div class="field"><label for="starts_on">开始日期</label><input class="input" id="starts_on" name="starts_on" type="date" required value="${esc(plan ? plan.starts_on : today())}"></div><div class="field full scope-students ${plan && plan.scope === 'selected_students' ? '' : 'hidden'}"><label>选择学生</label><div class="student-checks">${students || '<span class="help">团队中还没有学生。</span>'}</div></div></div></section><section class="card"><div class="card-head"><h2>子打卡项目</h2><button class="btn btn-sm btn-soft" type="button" data-act="add-task-item">＋ 添加子打卡</button></div><div id="task-items">${items.map((it, i) => taskItemEditor(it, i)).join('')}</div><p class="help">每项分别设置截止时间和每周打卡日。图片打卡截止后 24 小时内可以补交。</p></section><div class="btn-row" style="margin-top:12px">${primaryButton(plan ? '保存修改' : '发布任务', 'save-task-plan')}<button class="btn" type="button" data-act="cancel-task-edit">取消</button></div></form>`;
    }
    const rows = ctx.plans.map((plan) => {
      const items = ctx.itemsByPlan[plan.id] || [];
      const label = ({ active: '進行中', withdrawn: '已撤回', ended: '已结束', hidden: '已删除（隐藏）' })[plan.state] || plan.state;
      return `<article class="task-card"><div class="card-head"><div><h3>${esc(plan.title)}</h3><div class="task-meta">${esc(planScopeName(plan, ctx))} · ${items.length} 项 · 开始 ${dateLabel(plan.starts_on)}</div></div><span class="pill ${plan.state === 'active' ? '' : 'pill-muted'}">${esc(label.replace('進', '进'))}</span></div>${items.map((it) => `<div class="task-item-row"><span>${esc(it.title)}</span><span class="task-meta">${esc(timeLabel(it.deadline_time))} 截止 · 周${(it.weekdays || []).map((d) => WEEK[d - 1]).join('、')}</span></div>`).join('')}<div class="btn-row" style="margin-top:9px">${plan.state === 'active' ? `<button class="btn btn-sm" data-act="edit-plan" data-plan="${plan.id}">编辑</button><button class="btn btn-sm" data-act="task-action" data-action="withdraw" data-plan="${plan.id}">撤回任务</button><button class="btn btn-sm" data-act="task-action" data-action="end" data-plan="${plan.id}">结束任务</button><button class="btn btn-sm btn-danger" data-act="task-action" data-action="delete" data-plan="${plan.id}">删除（隐藏）</button>` : ''}</div></article>`;
    }).join('');
    const currentClasses = ctx.classes.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
    return `${pageHead('任务管理', `${ctx.team.name} · ${ctx.team.team_code}`, `<button class="btn btn-primary" data-act="new-plan">＋ 布置任务</button>`)}<section class="card"><div class="card-head"><h2>已布置任务</h2><span class="pill">${ctx.plans.length} 个任务模块</span></div>${rows || '<div class="empty">还没有任务计划。布置任务后，学生会在团队页面看到需要打卡的项目。</div>'}</section>${role === 'teacher' ? `<section class="card"><div class="card-head"><h2>班级管理</h2><button class="btn btn-sm" data-act="navigate" data-view="classes">查看班级</button></div><form data-form="create-class" class="btn-row"><input type="hidden" name="team_id" value="${ctx.team.id}"><input class="input" name="class_name" required maxlength="80" placeholder="输入新班级名称"><button class="btn btn-primary" type="submit" data-act="form-submit">创建并生成班级代号</button></form></section>` : ''}`;
  }
  function taskItemEditor(item, index) {
    const days = (item.weekdays || []).map(Number);
    return `<div class="form-item" data-task-item data-item-id="${esc(item.id || '')}"><div class="form-item-head"><span>子打卡 ${index + 1}</span><button class="btn btn-sm btn-danger" type="button" data-act="remove-task-item">移除</button></div><div class="form-item-grid"><div class="field" style="margin:0"><label>项目名称</label><input class="input" data-item-title required maxlength="120" value="${esc(item.title)}" placeholder="例如：俯卧撑"></div><div class="field" style="margin:0"><label>截止时间</label><input class="input" data-item-deadline type="time" required value="${esc(timeLabel(item.deadline_time) || '23:59')}"></div></div><div class="field" style="margin:9px 0 0"><label>每周打卡日</label><div class="weekday">${WEEK.map((d, i) => `<label><input type="checkbox" data-weekday value="${i + 1}" ${days.includes(i + 1) ? 'checked' : ''}>${d}</label>`).join('')}</div></div></div>`;
  }

  async function renderInvites() {
    if (!state.systemAdmin) throw new Error('not_system_admin');
    const invites = await readAll(() => cloud.database.from('campus_invite_codes').select('*').order('created_at', { ascending: false }).order('id'));
    const activeTeams = state.teams.filter((t) => !t.hidden);
    const options = activeTeams.map((t) => `<option value="${t.id}">${esc(t.name)} · ${esc(t.team_code)}</option>`).join('');
    const rows = invites.map((invite) => {
      const team = state.teams.find((t) => t.id === invite.team_id);
      const ended = invite.revoked_at || (invite.expires_at && invite.expires_at <= new Date().toISOString()) || invite.used_count >= invite.max_uses;
      const status = invite.revoked_at ? '<span class="pill pill-muted">已撤销</span>' : invite.expires_at && invite.expires_at <= new Date().toISOString() ? '<span class="pill pill-warn">已过期</span>' : invite.used_count >= invite.max_uses ? '<span class="pill pill-muted">名额已用完</span>' : '<span class="pill">有效</span>';
      return `<tr><td><span class="code">${esc(invite.code)}</span></td><td>${esc(roleText(invite.invite_type))}</td><td>${esc(team ? team.name : invite.invite_type === 'student' ? '学生注册后搜索团队' : '创建团队权限')}</td><td>${invite.used_count} / ${invite.max_uses}</td><td>${status}</td><td>${!ended ? `<button class="btn btn-sm" data-act="copy" data-copy="${esc(invite.code)}">复制</button> <button class="btn btn-sm btn-danger" data-act="revoke-invite" data-id="${invite.id}">撤销</button>` : ''}</td></tr>`;
    }).join('');
    return `${pageHead('系统管理 · 邀请码', '创建可限人数的邀请码，分配学生、教师或团队负责人权限', `<button class="btn" data-act="navigate" data-view="teams">校园团队</button>`)}${statsCards([{ value: activeTeams.length, label: '在用校园团队' }, { value: invites.filter((i) => !i.revoked_at && i.used_count < i.max_uses).length, label: '仍可使用的邀请码' }, { value: invites.reduce((n, i) => n + Math.max(0, i.max_uses - i.used_count), 0), label: '剩余注册名额' }, { value: invites.filter((i) => i.invite_type === 'teacher').length, label: '教师邀请码' }])}<div class="grid-2"><section class="card"><div class="card-head"><h2>创建邀请码</h2></div><form data-form="issue-invite"><div class="form-grid"><div class="field"><label for="invite_type">权限类型</label><select class="select" id="invite_type" name="type" data-act="invite-type"><option value="student">学生邀请码</option><option value="teacher">教师邀请码</option><option value="team_leader">校园团队负责人邀请码</option></select></div>${input('max_uses', '可注册人数', '10', { type: 'number', required: true, min: 1, max: 10000 })}<div class="field full invite-team-field hidden"><label for="invite_team">绑定校园团队（教师码必选）</label><select class="select" id="invite_team" name="team_id"><option value="">选择校园团队</option>${options}</select></div>${input('expires_at', '有效期（可选）', '', { type: 'datetime-local' })}</div><div class="notice" style="margin:12px 0">学生邀请码只授予学生身份；教师邀请码绑定所选团队；负责人邀请码获得创建一个在用团队的资格。</div><div class="error">${esc(state.error)}</div>${primaryButton('生成邀请码', 'issue-invite', 'btn-block')}</form></section><section class="card"><div class="card-head"><h2>管理规则</h2><span class="pill">系统管理员</span></div><div class="member-row"><span>名额扣减</span><strong>成功完成授权时</strong></div><div class="member-row"><span>邀请码过期</span><strong>默认不过期</strong></div><div class="member-row"><span>邀请码撤销</span><strong>撤销后不能继续注册</strong></div><div class="notice" style="margin-top:12px">系统管理员权限由维护人员在数据库中配置，不允许通过注册表单自行授予。</div></section></div><section class="card"><div class="card-head"><h2>已生成的邀请码</h2><span class="pill">${invites.length} 个</span></div><div class="table-wrap"><table class="table"><thead><tr><th>邀请码</th><th>类型</th><th>绑定团队</th><th>已用 / 上限</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows || '<tr><td colspan="6"><div class="empty">还没有邀请码。</div></td></tr>'}</tbody></table></div></section>`;
  }

  function reportStudentFilter(ctx) {
    if (state.view !== 'reports' || !state.studentFilter) return '';
    if (!ctx.members.some((m) => m.profile_id === state.studentFilter)) { state.studentFilter = ''; return ''; }
    return state.studentFilter;
  }
  async function renderReports() {
    if (!state.team) return selectTeamBanner('统计与导出', '按团队、班级和日期查看打卡');
    const start = state.reportStart || today(), end = state.reportEnd || today();
    if ((new Date(end) - new Date(start)) / 86400000 > 92) return `${pageHead('统计与导出', '一次最多统计 92 天')}<section class="card"><p class="inline-error">所选时间范围超过 92 天，请缩短日期范围。</p><button class="btn" data-act="reset-report-range">重设为今天</button></section>`;
    if (start > end) return `${pageHead('统计与导出', '开始日期必须早于结束日期')}<section class="card"><p class="inline-error">日期范围无效。</p><button class="btn" data-act="reset-report-range">重设为今天</button></section>`;
    const ctx = await teamContext(state.team.id, end, { withPhotos: false });
    const classFilter = state.reportClass || '';
    const filterStudent = reportStudentFilter(ctx);
    const filterProfile = filterStudent ? ctx.profileById[filterStudent] : null;
    const assignments = await reportAssignments(ctx, classFilter, start, end, filterStudent);
    const allCheckins = await readAll(() => cloud.database.from('campus_checkins').select('*').eq('team_id', ctx.team.id).gte('checkin_date', start).lte('checkin_date', end).order('checkin_date').order('submitted_at').order('id'));
    const isAssignedCheckin = assignedCheckinFilter(ctx, assignments);
    const checkins = allCheckins.filter(isAssignedCheckin);
    let expected = 0, done = 0;
    const itemTotals = [];
    for (const { plan, recipients } of assignments) {
      const planItems = ctx.itemsByPlan[plan.id] || [];
      let itemExpected = 0, itemDone = 0;
      const terminalDay = planTerminalDay(plan);
      const dates = datesBetween(start, end).filter((d) => d >= plan.starts_on && (!terminalDay || d <= terminalDay));
      for (const d of dates) {
        const wd = isoWeekday(d);
        const dueItems = planItems.filter((i) => (i.weekdays || []).includes(wd) && taskDueBeforePlanTerminal(plan, i, d));
        itemExpected += dueItems.length * recipients.length;
        for (const it of dueItems) {
          for (const member of recipients) {
            if (checkins.some((c) => c.task_item_id === it.id && c.profile_id === member.profile_id && c.checkin_date === d)) itemDone += 1;
          }
        }
      }
      expected += itemExpected; done += itemDone;
      itemTotals.push({ plan, expected: itemExpected, done: itemDone, recipients, items: planItems });
    }
    const missing = await missingInRange(ctx, assignments, checkins, start, end, classFilter);
    const classOptions = ctx.classes.map((c) => `<option value="${c.id}" ${classFilter === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
    const planTable = itemTotals.map((row) => `<tr><td><strong>${esc(row.plan.title)}</strong></td><td>${esc(planScopeName(row.plan, ctx))}</td><td>${row.expected}</td><td>${row.done}</td><td>${Math.max(0, row.expected - row.done)}</td><td>${pct(row.done, row.expected)}</td><td>${row.recipients.length}</td></tr>`).join('');
    const missingTable = missing.slice(0, 150).map((x) => `<tr><td>${dateLabel(x.date)}</td><td>${esc(x.name)}</td><td>${esc(x.className)}</td><td>${esc(x.task)}</td></tr>`).join('');
    const lateCount = checkins.filter((c) => c.state === 'late').length;
    return `${pageHead('统计与导出', `${ctx.team.name} · ${ctx.team.team_code}`, `<button class="btn btn-primary" data-act="export-report">导出当前统计 CSV</button>`)}<section class="card"><div class="filters"><label class="subtle">日期</label><input class="input" type="date" data-act="report-start" value="${esc(start)}"><span class="subtle">至</span><input class="input" type="date" data-act="report-end" value="${esc(end)}"><label class="subtle">班级</label><select class="select" data-act="report-class"><option value="">全部班级</option>${classOptions}</select>${filterStudent ? `<span class="pill">指定学生：${esc(filterProfile ? filterProfile.display_name : '学生')}</span><button class="btn btn-sm" data-act="clear-student-filter">查看全团队</button>` : ''}<button class="btn btn-sm" data-act="apply-report">查询</button></div></section>${statsCards([{ value: expected, label: '应打卡项' }, { value: done, label: '已打卡项' }, { value: pct(done, expected), label: '完成率' }, { value: lateCount, label: '补交记录' }])}<section class="card"><div class="card-head"><h2>各任务完成情况</h2></div><div class="table-wrap"><table class="table"><thead><tr><th>任务模块</th><th>布置范围</th><th>应打卡</th><th>已完成</th><th>未完成</th><th>完成率</th><th>人数</th></tr></thead><tbody>${planTable || '<tr><td colspan="7"><div class="empty">所选范围内没有已发布任务。</div></td></tr>'}</tbody></table></div></section><section class="card"><div class="card-head"><h2>未打卡名单</h2><span class="pill pill-muted">${missing.length} 条</span></div><div class="table-wrap"><table class="table"><thead><tr><th>日期</th><th>学生</th><th>班级</th><th>未完成任务</th></tr></thead><tbody>${missingTable || '<tr><td colspan="4"><div class="empty">所选范围内没有未打卡项。</div></td></tr>'}</tbody></table></div>${missing.length > 150 ? `<p class="help">页面显示前 150 条；导出的 CSV 包含全部 ${missing.length} 条。</p>` : ''}</section><section class="card"><div class="card-head"><h2>补交记录</h2></div>${lateCount ? `<div class="table-wrap"><table class="table"><thead><tr><th>日期</th><th>学生</th><th>任务</th><th>超时时长</th><th>提交时间</th></tr></thead><tbody>${checkins.filter((c) => c.state === 'late').slice(0, 100).map((c) => { const p = ctx.profileById[c.profile_id]; const it = ctx.items.find((i) => i.id === c.task_item_id); return `<tr><td>${dateLabel(c.checkin_date)}</td><td>${esc(p ? p.display_name : '学生')}</td><td>${esc(it ? it.title : c.task_title)}</td><td>${fmtDuration(c.late_seconds)}</td><td>${new Date(c.submitted_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</td></tr>`; }).join('')}</tbody></table></div>` : '<div class="empty">所选范围没有补交记录。</div>'}</section>`;
  }
  async function reportAssignments(ctx, classId, start, end, studentId) {
    const classProfileIds = classId
      ? new Set(ctx.classMembers.filter((member) => member.class_id === classId).map((member) => member.profile_id))
      : null;
    const studentProfile = studentId || '';
    const plans = ctx.plans.filter((item) => {
      const terminalDay = planTerminalDay(item);
      return item.starts_on <= end && (!terminalDay || terminalDay >= start);
    });
    const assignments = await recipientsForPlans(ctx, plans);
    return assignments.map(({ plan, recipients }) => ({
      plan,
      recipients: recipients.filter((member) => (!classProfileIds || classProfileIds.has(member.profile_id)) && (!studentProfile || member.profile_id === studentProfile))
    })).filter(({ recipients }) => (!classId && !studentProfile) || recipients.length > 0);
  }
  function assignedCheckinFilter(ctx, assignments) {
    const itemById = new Map((ctx.allItems || ctx.items).map((item) => [item.id, item]));
    const recipientsByPlan = new Map(assignments.map(({ plan, recipients }) => [plan.id, new Set(recipients.map((member) => member.profile_id))]));
    const assignmentByPlan = new Map(assignments.map((assignment) => [assignment.plan.id, assignment]));
    return (checkin) => {
      const item = itemById.get(checkin.task_item_id);
      const recipients = item && recipientsByPlan.get(item.task_plan_id);
      const assignment = item && assignmentByPlan.get(item.task_plan_id);
      const terminalAt = assignment && planTerminalAt(assignment.plan);
      const beforeTerminal = !terminalAt || new Date(checkin.submitted_at) <= terminalAt;
      return Boolean(recipients && recipients.has(checkin.profile_id) && beforeTerminal);
    };
  }
  function planTerminalAt(plan) {
    const times = [plan.withdrawn_at, plan.ended_at, plan.hidden_at]
      .filter(Boolean).map((value) => new Date(value)).filter((value) => !Number.isNaN(value.getTime()));
    return times.length ? new Date(Math.min(...times.map((value) => value.getTime()))) : null;
  }
  function planTerminalDay(plan) {
    const terminalAt = planTerminalAt(plan);
    return terminalAt ? terminalAt.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '';
  }
  function taskDueBeforePlanTerminal(plan, item, date) {
    const terminalAt = planTerminalAt(plan);
    if (!terminalAt) return true;
    const dueAt = new Date(`${date}T${timeLabel(item.deadline_time)}:00+08:00`);
    return !Number.isNaN(dueAt.getTime()) && dueAt <= terminalAt;
  }
  async function missingInRange(ctx, assignments, checkins, start, end, classId) {
    const list = [];
    const completed = new Set(checkins.map((checkin) => `${checkin.task_item_id}:${checkin.profile_id}:${checkin.checkin_date}`));
    const dates = datesBetween(start, end);
    for (const { plan, recipients } of assignments) {
      const items = ctx.itemsByPlan[plan.id] || [];
      const terminalDay = planTerminalDay(plan);
      for (const d of dates.filter((date) => date >= plan.starts_on && (!terminalDay || date <= terminalDay))) {
        const wd = isoWeekday(d);
        for (const item of items.filter((i) => (i.weekdays || []).includes(wd) && taskDueBeforePlanTerminal(plan, i, d))) {
          for (const member of recipients) {
            if (completed.has(`${item.id}:${member.profile_id}:${d}`)) continue;
            const classMember = ctx.classMembers.find((m) => m.profile_id === member.profile_id && (!classId || m.class_id === classId));
            const cl = classMember && ctx.classById[classMember.class_id];
            const p = ctx.profileById[member.profile_id];
            list.push({ date: d, name: p ? p.display_name : '学生', className: cl ? cl.name : '未分班', task: item.title, profileId: member.profile_id, itemId: item.id });
          }
        }
      }
    }
    return list;
  }
  function datesBetween(start, end) {
    const out = [], d = new Date(start + 'T12:00:00+08:00'), last = new Date(end + 'T12:00:00+08:00');
    while (d <= last && out.length <= 93) { out.push(d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })); d.setDate(d.getDate() + 1); }
    return out;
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
    const start = state.reportStart || today(), end = state.reportEnd || today();
    const ctx = await teamContext(state.team.id, end, { withPhotos: false });
    const scopeClassId = classId || '';
    const studentId = reportStudentFilter(ctx);
    const assignments = await reportAssignments(ctx, scopeClassId, start, end, studentId);
    const allCheckins = await readAll(() => cloud.database.from('campus_checkins').select('*').eq('team_id', ctx.team.id).gte('checkin_date', start).lte('checkin_date', end).order('checkin_date').order('submitted_at').order('id'));
    const checkins = allCheckins.filter(assignedCheckinFilter(ctx, assignments));
    const missing = await missingInRange(ctx, assignments, checkins, start, end, scopeClassId);
    const head = ['日期', '学生', '班级', '任务', '状态', '超时秒数', '超时时长', '提交时间'];
    const rows = [head];
    checkins.forEach((c) => {
      const p = ctx.profileById[c.profile_id];
      const item = ctx.allItems.find((i) => i.id === c.task_item_id);
      const classMember = ctx.classMembers.find((m) => m.profile_id === c.profile_id && (!scopeClassId || m.class_id === scopeClassId));
      const cl = classMember && ctx.classById[classMember.class_id];
      rows.push([c.checkin_date, p ? p.display_name : '', cl ? cl.name : '未分班', item ? item.title : c.task_title, c.state === 'late' ? '补交' : '按时', c.late_seconds, c.state === 'late' ? fmtDuration(c.late_seconds) : '', new Date(c.submitted_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })]);
    });
    missing.forEach((m) => rows.push([m.date, m.name, m.className, m.task, '未完成', '', '', '']));
    downloadCsv(`校园团队打卡-${filenameDate(start)}-${filenameDate(end)}.csv`, rows);
    notify('统计已导出');
  }
  async function exportMissing() {
    const start = state.reportStart || today(), end = state.reportEnd || today();
    if (!state.team) throw new Error('请先选择校园团队');
    const ctx = await teamContext(state.team.id, end, { withPhotos: false });
    const classId = state.view === 'classes' ? state.selectedClass || '' : state.view === 'reports' ? state.reportClass || '' : '';
    const studentId = reportStudentFilter(ctx);
    const assignments = await reportAssignments(ctx, classId, start, end, studentId);
    const allCheckins = await readAll(() => cloud.database.from('campus_checkins').select('*').eq('team_id', ctx.team.id).gte('checkin_date', start).lte('checkin_date', end).order('checkin_date').order('submitted_at').order('id'));
    const checkins = allCheckins.filter(assignedCheckinFilter(ctx, assignments));
    const missing = await missingInRange(ctx, assignments, checkins, start, end, classId);
    downloadCsv(`未打卡名单-${filenameDate(start)}-${filenameDate(end)}.csv`, [['日期','学生','班级','任务'], ...missing.map((m) => [m.date,m.name,m.className,m.task])]);
    notify(`已导出 ${missing.length} 条未完成记录`);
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
    const ctx = await teamContext();
    const item = ctx.items.find((i) => i.id === state.checkinItemId);
    if (!item) return `${pageHead('上传图片', '任务不存在或已结束')}<button class="btn" data-act="navigate" data-view="dashboard">返回</button>`;
    const plan = ctx.planById[item.task_plan_id];
    const day = state.checkinDate || today();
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
        const email = String(data.get('email') || '').trim().toLowerCase();
        const password = String(data.get('password') || '');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new Error('请输入正确的邮箱地址');
        const result = await cloud.auth.signInWithPassword({ email, password });
        if (result.error) throw result.error;
        if (!result.data) throw new Error('登录后没有取得会话，请检查邮箱确认设置');
        await resolveIdentity();
        state.view = !state.profile && !state.systemAdmin ? 'unregistered' : (state.systemAdmin && !state.profile ? 'invites' : 'dashboard');
        await render();
      } else if (type === 'register' || type === 'register-existing') {
        const name = String(data.get('full_name') || '').trim();
        const code = String(data.get('invite_code') || '').trim().toUpperCase();
        if (!name || name.length > 80) throw new Error('姓名需填写且不能超过 80 个字');
        if (!code) throw new Error('请输入邀请码');
        if (type === 'register') {
          const email = String(data.get('email') || '').trim().toLowerCase();
          const password = String(data.get('password') || ''), confirm = String(data.get('confirm_password') || '');
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new Error('请输入正确的邮箱地址');
          if (password.length < 6) throw new Error('密码至少 6 位');
          if (password !== confirm) throw new Error('两次输入的密码不一致');
          let result = await cloud.auth.signUp({ email, password });
          if (result.error && !/already|registered/i.test(result.error.message || '')) throw result.error;
          let user = result.data && result.data.user;
          if (!user) {
            const retry = await cloud.auth.signInWithPassword({ email, password });
            if (retry.error) throw new Error(/already|registered/i.test((result.error && result.error.message) || '') ? '这个邮箱已经注册，请登录或找回密码。' : '账号已创建，但还没有登录会话；请确认邮箱，随后再登录完成身份登记。');
            user = retry.data && retry.data.user;
          }
          if (!user) throw new Error('注册成功，但没有取得登录会话。请返回登录后再用邀请码完成校园登记。');
          try {
            await rpc('campus_register_with_invite', { p_code: code, p_full_name: name });
            await resolveIdentity();
            state.pendingFullName = '';
            state.view = state.systemAdmin && !state.profile ? 'invites' : 'dashboard';
            await render();
            notify('校园账号已开通');
            return;
          } catch (registrationError) {
            if (/already_registered/i.test((registrationError && registrationError.message) || '')) {
              await resolveIdentity();
              if (state.profile || state.systemAdmin) {
                state.view = state.systemAdmin && !state.profile ? 'invites' : 'dashboard';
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
            notify(`账号已创建，但邀请码登记未完成（${errText(registrationError)}）。请用该邮箱和密码登录后继续邀请码注册，或直接在此输入有效邀请码。`, 7000);
            return;
          }
        }
        const reg = await rpc('campus_register_with_invite', { p_code: code, p_full_name: name });
        await resolveIdentity();
        state.pendingFullName = '';
        state.view = state.profile ? 'dashboard' : 'invites';
        await render();
        notify(reg && reg.team_id ? '已登记并绑定教师团队' : '校园身份已登记');
      } else if (type === 'forgot-send') {
        const email = String(data.get('email') || '').trim().toLowerCase();
        if (!email) throw new Error('请输入注册邮箱');
        const result = await cloud.auth.resetPasswordForEmail(email);
        if (result.error) throw result.error;
        state.recoveryEmail = email; state.recoverySent = true; state.view = 'forgot'; await render(); notify('验证码邮件已发送，请检查邮箱');
      } else if (type === 'forgot-verify') {
        const email = String(data.get('email') || '').trim().toLowerCase();
        const token = String(data.get('token') || '').trim();
        const password = String(data.get('new_password') || ''), confirm = String(data.get('confirm_password') || '');
        if (!token) throw new Error('请输入邮箱验证码');
        if (password.length < 6) throw new Error('新密码至少 6 位');
        if (password !== confirm) throw new Error('两次输入的新密码不一致');
        const verified = await cloud.auth.verifyOtp({ email, token });
        if (verified.error) throw verified.error;
        const updated = await cloud.auth.updateUser({ password });
        if (updated.error) throw updated.error;
        await cloud.auth.signOut(); state.session = null; state.recoverySent = false; state.recoveryEmail = ''; state.view = 'login'; await render(); notify('密码已更新，请使用新密码登录');
      } else if (type === 'create-team') {
        const result = await rpc('campus_create_team', { p_name: String(data.get('team_name') || '').trim() });
        await resolveIdentity(); state.view = 'dashboard'; await render(); notify('校园团队已创建，团队代号：' + result.team_code, 6000);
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
        const rawItems = [...form.querySelectorAll('[data-task-item]')].map((row) => ({
          id: row.dataset.itemId || '', title: row.querySelector('[data-item-title]').value.trim(),
          deadline_time: row.querySelector('[data-item-deadline]').value,
          weekdays: [...row.querySelectorAll('[data-weekday]:checked')].map((x) => Number(x.value))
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
        state.editPlan = null; state.planClassId = ''; state.view = 'tasks'; await render(); notify(form.dataset.plan ? '任务已更新' : '任务已发布');
      } else if (type === 'issue-invite') {
        const exp = String(data.get('expires_at') || '').trim();
        const expires = exp ? new Date(exp + '+08:00').toISOString() : null;
        const result = await rpc('campus_issue_invite', {
          p_type: data.get('type'), p_max_uses: Number(data.get('max_uses')),
          p_team_id: data.get('type') === 'teacher' ? (data.get('team_id') || null) : null,
          p_expires_at: expires
        });
        await render(); notify('邀请码已生成：' + result.code + '（请复制并发给注册者）', 8000);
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
    if (block) block.classList.toggle('hidden', type !== 'teacher');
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
      if (action === 'show-login') { state.error = ''; state.view = 'login'; await render(); }
      else if (action === 'show-register') { state.error = ''; state.view = 'register'; await render(); }
      else if (action === 'show-forgot') { state.error = ''; state.recoveryEmail = ''; state.recoverySent = false; state.view = 'forgot'; await render(); }
      else if (action === 'change-recovery-email') { state.error = ''; state.recoverySent = false; state.view = 'forgot'; await render(); }
      else if (action === 'resend-recovery') {
        if (!state.recoveryEmail) throw new Error('请先填写邮箱');
        const result = await cloud.auth.resetPasswordForEmail(state.recoveryEmail); if (result.error) throw result.error; notify('验证码已重新发送');
      } else if (action === 'logout') {
        const res = await cloud.auth.signOut(); if (res && res.error) throw res.error;
        state.session = null; state.profile = null; state.systemAdmin = false; state.studentFilter = ''; state.view = 'login'; await render();
      } else if (action === 'reload' || action === 'refresh') {
        if (state.session) await resolveIdentity(); await render();
      } else if (action === 'navigate') {
        if (state.view === 'reports' && button.dataset.view !== 'reports') state.studentFilter = '';
        state.view = button.dataset.view; state.error = ''; state.editPlan = null; state.planClassId = ''; state.checkinItemId = null; await render();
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
      } else if (action === 'export-report') await exportReport(state.reportClass || '');
      else if (action === 'export-class') await exportReport(button.dataset.class || state.reportClass || '');
      else if (action === 'export-missing') await exportMissing();
      else if (action === 'apply-report') { const a = document.querySelector('[data-act="report-start"]'), b = document.querySelector('[data-act="report-end"]'), c = document.querySelector('[data-act="report-class"]'); state.reportStart = a && a.value || today(); state.reportEnd = b && b.value || today(); state.reportClass = c && c.value || ''; await render(); }
      else if (action === 'reset-report-range') { state.reportStart = today(); state.reportEnd = today(); await render(); }
      else if (action === 'open-checkin') { state.checkinItemId = button.dataset.item; state.checkinDate = button.dataset.date || today(); state.pendingPhotos = []; state.view = 'submit-photo'; await render(); }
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
      console.error('[campus click]', error); notify(errText(error), 4500);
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
      const cm = await query(cloud.database.from('campus_class_members').select('profile_id').eq('class_id', classId).eq('active', true));
      const ids = new Set(cm.map((x) => x.profile_id));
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
    if (event.target.matches('[data-act="report-start"]')) state.reportStart = event.target.value;
    if (event.target.matches('[data-act="report-end"]')) state.reportEnd = event.target.value;
  });
  const baseRender = render;
  render = async function () {
    if (state.view === 'submit-photo') {
      app.innerHTML = appShell(await renderStudentSubmit());
      return;
    }
    return baseRender();
  };

  boot();
})();
