// 项目空壳专用：只操作内存中的示例数据，不连接线上项目。
(function () {
  const data = window.__fake.data;
  const client = window.supabase.createClient();
  const baseRpc = client.rpc.bind(client);
  const role = window.DEMO.role;
  const user = { id: role === 'student' ? 'auth-s1' : role === 'leader' ? 'auth-leader' : role === 'admin' ? 'auth-admin' : 'auth-teacher-1', email: role === 'admin' ? '管理员' : undefined };
  data.campus_profiles.push({ id: 'p-leader', auth_uid: 'auth-leader', display_name: '陈老师', account_type: 'team_leader', active: true });
  data.campus_team_members.push({ id: 'm-leader', team_id: 't-1', profile_id: 'p-leader', role: 'team_leader', active: true });
  data.campus_profiles.forEach(p => { p.display_name = ({ 'p-t1': '林老师', 'p-s1': '张三', 'p-s2': '李思远' })[p.id] || p.display_name; });
  data.campus_teams[0].name = '海棠校园一队'; data.campus_teams[1].name = '海棠校园二队';
  data.campus_task_plans[0].title = '每日阅读'; data.campus_task_items[0].title = '阅读 20 分钟';
  data.campus_invite_codes.push({ id: 'inv-demo', code: 'XS-DEMO-2026', invite_type: 'teacher', team_id: 't-1', team_ids: ['t-1','t-2'], max_uses: 20, used_count: 3, created_at: new Date().toISOString(), revoked_at: null, expires_at: null });
  const overview = () => data.campus_teams.map(t => ({...t, leader_count: 1, current_leader_count: 1, pending_leader_count: 0, leaders: [{display_name:'陈老师',status:'current'}], leader_names:['陈老师'], student_count: 2, teacher_count: 1 }));
  client.auth.getSession = async () => ({ data: {session: role === 'guest' ? null : {user}}, error:null });
  client.auth.signInWithPassword = async () => ({data:{user,session:{user}},error:null});
  client.rpc = async function (name, params) {
    if (name === 'campus_my_context') return {data:{profile: data.campus_profiles.find(p=>p.auth_uid===user.id)||null, system_admin:role==='admin', teams:role==='admin'||role==='teacher'?data.campus_teams:[data.campus_teams[0]], memberships:data.campus_team_members.filter(m=>m.profile_id===(data.campus_profiles.find(p=>p.auth_uid===user.id)||{}).id)},error:null};
    if (name === 'campus_my_flags') return {data:{login_name:role==='student'?'zs001':'linls',must_change_password:false},error:null};
    if (name === 'campus_admin_team_overview') return window.__demoFailOverview ? {data:null,error:new Error('网络连接中断，请重试')} : {data:overview(),error:null};
    if (name === 'campus_admin_teams') return {data:overview(),error:null};
    if (name === 'campus_check_logins') return {data:[],error:null};
    if (name === 'campus_login_available') return {data:{available:true},error:null};
    if (name === 'campus_invite_public_info') return {data:{valid:true,invite_type:'teacher',teams:data.campus_teams,team_count:2},error:null};
    if (name === 'campus_admin_create_student' || name === 'campus_admin_create_account') return {data:{ok:true,login:params.p_login,role:params.p_role||'student'},error:null};
    if (name === 'campus_issue_invite') return {data:{code:'XS-DEMO-NEW',id:'inv-new',team_ids:params.p_team_ids||[]},error:null};
    if (name === 'campus_change_password' || name === 'campus_reset_password_with_invite') return {data:{ok:true},error:null};
    return baseRpc(name,params);
  };
  window.fetch = async () => { throw new Error('项目空壳不连接网络'); };
  const NativeXHR = window.XMLHttpRequest;
  window.XMLHttpRequest = function () {const x = new NativeXHR();x.open = () => {throw new Error('项目空壳不连接网络');};return x;};
  document.addEventListener('click', function(e){const a=e.target.closest('a[href]');if(a){e.preventDefault();}}, true);
})();
