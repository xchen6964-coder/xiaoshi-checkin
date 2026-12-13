// 仅供单文件项目空壳演示；全部数据在当前 iframe 内存中，不连接线上。
(function () {
  const data = window.__fake.data, client = window.supabase.createClient();
  const baseRpc = client.rpc.bind(client), role = window.DEMO.role;
  const now = () => new Date().toISOString();
  let serial = 10, signedIn = role !== 'guest';
  let user = { id: role === 'student' ? 'auth-s1' : role === 'leader' ? 'auth-leader' : role === 'admin' ? 'auth-admin' : 'auth-teacher-1', email: role === 'admin' ? '管理员' : undefined };
  const occupied = new Set(['zs001', 'lsy001', 'linls']);
  window.__demoOccupiedLogins = occupied;
  window.__demoAccountCalls = [];
  data.campus_profiles.push({ id: 'p-leader', auth_uid: 'auth-leader', display_name: '陈老师', account_type: 'team_leader', active: true });
  data.campus_team_members.push({ id: 'm-leader', team_id: 't-1', profile_id: 'p-leader', role: 'team_leader', active: true });
  data.campus_profiles.forEach(p => { p.display_name = ({ 'p-t1': '林老师', 'p-s1': '张三', 'p-s2': '李思远' })[p.id] || p.display_name; p.login_name = ({ 'p-t1': 'linls', 'p-s1': 'zs001', 'p-s2': 'lsy001', 'p-leader': 'chenls' })[p.id] || p.login_name || ''; });
  data.campus_teams.forEach((t, i) => { t.name = ['海棠校园一队', '海棠校园二队'][i] || t.name; t.team_code = String(i + 1).padStart(3, '0'); });
  data.campus_task_plans[0].title = '每日阅读'; data.campus_task_items[0].title = '阅读 20 分钟';
  data.campus_invite_codes.push(
    { id: 'inv-demo', code: '246810', invite_type: 'teacher', team_id: 't-1', team_ids: ['t-1', 't-2'], max_uses: 20, used_count: 3, created_at: now(), revoked_at: null, expires_at: null },
    { id: 'inv-revoked', code: '123456', invite_type: 'student', team_id: null, team_ids: [], max_uses: 10, used_count: 1, created_at: now(), revoked_at: now(), expires_at: null },
    { id: 'inv-legacy', code: 'XS-OLD-DEMO', invite_type: 'student', team_id: null, team_ids: [], max_uses: 10, used_count: 0, created_at: now(), revoked_at: null, expires_at: null }
  );
  const result = data => ({ data, error: null });
  const failure = message => ({ data: null, error: new Error(message) });
  const overview = () => data.campus_teams.map(t => ({ ...t, leader_count: 1, current_leader_count: 1, pending_leader_count: 0, leaders: [{ display_name: '陈老师', status: 'current' }], leader_names: ['陈老师'], student_count: 2, teacher_count: 1 }));
  const directoryRows = teamId => data.campus_team_members.filter(m => m.team_id === teamId && m.active).map(m => {
    const p = data.campus_profiles.find(x => x.id === m.profile_id) || {};
    return { profile_id: m.profile_id, display_name: p.display_name || '成员', role: m.role, class_id: null };
  });
  client.auth.getSession = async () => result({ session: signedIn ? { user } : null });
  client.auth.signUp = async ({ email }) => { signedIn = true; user = { id: 'demo-auth-' + (++serial), email }; return result({ user, session: { user } }); };
  client.auth.signInWithPassword = async () => { signedIn = true; return result({ user, session: { user } }); };
  client.auth.signOut = async () => { signedIn = false; return result(null); };
  client.rpc = async function (name, params = {}) {
    if (name === 'campus_my_context') {
      const profile = data.campus_profiles.find(p => p.auth_uid === user.id) || null;
      const memberships = data.campus_team_members.filter(m => m.profile_id === profile?.id && m.active);
      const teams = role === 'admin' ? data.campus_teams : data.campus_teams.filter(t => memberships.some(m => m.team_id === t.id));
      return result({ profile, system_admin: role === 'admin', teams, memberships });
    }
    if (name === 'campus_my_flags') return result({ login_name: role === 'student' ? 'zs001' : 'linls', must_change_password: false });
    if (name === 'campus_admin_team_overview') return window.__demoFailOverview ? failure('网络连接中断，请重试') : result(overview());
    if (name === 'campus_admin_teams') return result(overview());
    if (name === 'campus_team_member_directory') {
      const rows = directoryRows(params.p_team_id);
      return result(role === 'admin' || role === 'teacher' || role === 'leader' || data.campus_teams.find(t => t.id === params.p_team_id)?.student_staff_visible
        ? rows : rows.filter(m => m.role === 'student'));
    }
    if (name === 'campus_team_member_count') return result(directoryRows(params.p_team_id).length);
    if (name === 'campus_admin_set_member_visibility') {
      const team = data.campus_teams.find(t => t.id === params.p_team_id);
      if (!team) return failure('team_not_found');
      team.student_staff_visible = !!params.p_visible;
      return result({ team_id: team.id, student_staff_visible: team.student_staff_visible });
    }
    if (name === 'campus_admin_account_directory') {
      let rows = data.campus_profiles.map(p => {
        const member = data.campus_team_members.find(m => m.profile_id === p.id && m.active);
        const team = member && data.campus_teams.find(t => t.id === member.team_id);
        return { profile_id:p.id, display_name:p.display_name, login_name:p.login_name || (p.id === 'p-s1' ? 'zs001' : p.id === 'p-s2' ? 'lsy001' : p.id === 'p-t1' ? 'linls' : ''), account_type:p.account_type, must_change_password:false, team_id:team?.id || null, team_name:team?.name || null, team_code:team?.team_code || null, class_id:null, class_name:null };
      });
      if (params.p_search) rows = rows.filter(r => r.display_name?.includes(params.p_search) || r.login_name?.includes(params.p_search));
      if (params.p_team_id) rows = rows.filter(r => r.team_id === params.p_team_id);
      if (params.p_class_id) rows = rows.filter(r => r.class_id === params.p_class_id);
      return result(rows);
    }
    if (name === 'campus_admin_reset_password') return result({ temporary_password: 'demoTemp1234' });
    if (name === 'campus_login_available') {
      if (window.__demoLoginDelay) await window.__demoLoginDelay();
      window.__demoAccountCalls.push(params.p_login);
      return result({ available: !occupied.has(params.p_login) && !window.__demoExhaustPrefix?.some(p => params.p_login.startsWith(p)) });
    }
    if (name === 'campus_invite_public_info') {
      const invite = data.campus_invite_codes.find(i => i.code === params.p_code && !i.revoked_at && i.used_count < i.max_uses);
      return result(invite ? { valid: true, invite_type: invite.invite_type, teams: data.campus_teams.filter(t => invite.team_ids.includes(t.id)), team_count: invite.team_ids.length } : { valid: false });
    }
    if (name === 'campus_admin_create_student' || name === 'campus_admin_create_account') {
      if (occupied.has(params.p_login)) return failure('login_taken');
      occupied.add(params.p_login);
      return result({ ok: true, login: params.p_login, role: params.p_role || 'student' });
    }
    if (name === 'campus_issue_invite') {
      const code = String(600000 + (++serial));
      const teamIds = params.p_type === 'teacher' ? data.campus_teams.filter(t => !t.hidden).map(t => t.id) : params.p_type === 'team_leader' ? [params.p_team_id].filter(Boolean) : [];
      const invite = { id: 'inv-' + serial, code, invite_type: params.p_type, team_id: teamIds[0] || null, team_ids: teamIds, max_uses: params.p_max_uses, used_count: 0, created_at: now(), revoked_at: null, expires_at: params.p_expires_at || null };
      data.campus_invite_codes.push(invite);
      return result({ ...invite, type: invite.invite_type });
    }
    if (name === 'campus_revoke_invite' || name === 'campus_delete_revoked_invite') {
      const i = data.campus_invite_codes.findIndex(v => v.id === params.p_invite_id);
      if (i < 0) return failure('invite_not_found');
      if (name === 'campus_revoke_invite') data.campus_invite_codes[i].revoked_at = now();
      else { if (!data.campus_invite_codes[i].revoked_at) return failure('invite_not_revoked'); data.campus_invite_codes.splice(i, 1); }
      return result({ status: name === 'campus_revoke_invite' ? 'revoked' : 'deleted' });
    }
    if (name === 'campus_register_with_invite') {
      const invite = data.campus_invite_codes.find(v => v.code === params.p_code && !v.revoked_at && v.used_count < v.max_uses);
      if (!invite) return failure('invite_invalid');
      let profile = data.campus_profiles.find(v => v.auth_uid === user.id);
      if (!profile) { profile = { id: 'demo-profile-' + (++serial), auth_uid: user.id, display_name: params.p_full_name, account_type: invite.invite_type, active: true }; data.campus_profiles.push(profile); }
      const teams = invite.invite_type === 'teacher' ? invite.team_ids : [];
      for (const teamId of teams) if (!data.campus_team_members.some(m => m.team_id === teamId && m.profile_id === profile.id && m.active)) data.campus_team_members.push({ id: 'demo-member-' + (++serial), team_id: teamId, profile_id: profile.id, role: 'teacher', active: true, joined_at: now() });
      invite.used_count += 1;
      return result({ profile_id: profile.id, account_type: profile.account_type, team_ids: teams, team_id: teams[0] || null });
    }
    if (name === 'campus_create_team' || name === 'campus_admin_create_team') {
      const team = { id: 'demo-team-' + (++serial), name: params.p_name, team_code: String(data.campus_teams.length + 1).padStart(3, '0'), hidden: false, created_at: now() };
      data.campus_teams.push(team); return result(team);
    }
    if (name === 'campus_set_login_name' || name === 'campus_change_password' || name === 'campus_reset_password_with_invite') return result({ ok: true });
    return baseRpc(name, params);
  };
  window.fetch = async () => { throw new Error('项目空壳不连接网络'); };
  const NativeXHR = window.XMLHttpRequest;
  window.XMLHttpRequest = function () { const x = new NativeXHR(); x.open = () => { throw new Error('项目空壳不连接网络'); }; return x; };
  document.addEventListener('click', e => { if (e.target.closest('a[href]')) e.preventDefault(); }, true);
})();
