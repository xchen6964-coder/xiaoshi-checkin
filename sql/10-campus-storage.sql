-- 校园团队图片使用独立私有桶，不能复用 shared：旧桶的 read 策略允许所有登录用户读。
-- 对象路径固定为 campus/<team_uuid>/<auth_uid>/<checkin_uuid>/<filename>。
-- PGlite 无 Supabase Storage 元数据表；此脚本必须在 Supabase SQL Editor 执行并线上验证。

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('campus-checkins', 'campus-checkins', false, 5242880, array['image/jpeg', 'image/png'])
on conflict (id) do update
  set public = false,
      file_size_limit = 5242880,
      allowed_mime_types = array['image/jpeg', 'image/png'];

create or replace function public.campus_storage_team_id(p_name text) returns uuid
language plpgsql immutable
as $$
begin
  if split_part(p_name, '/', 1) <> 'campus'
     or split_part(p_name, '/', 2) = ''
     or split_part(p_name, '/', 3) = ''
     or split_part(p_name, '/', 4) = '' then
    return null;
  end if;
  return split_part(p_name, '/', 2)::uuid;
exception when others then
  return null;
end $$;

create or replace function public.campus_storage_can_read(p_name text) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select public.campus_storage_team_id(p_name) is not null
     and split_part(p_name, '/', 3) <> ''
     and public.campus_can_read_team(public.campus_storage_team_id(p_name))
$$;

create or replace function public.campus_storage_can_insert(p_name text) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select public.campus_storage_team_id(p_name) is not null
     and split_part(p_name, '/', 3) = public.campus_jwt_uid()
     and public.campus_has_team_role(
       public.campus_storage_team_id(p_name), array['student']::campus_member_role[]
     )
$$;

create or replace function public.campus_storage_can_delete(p_name text) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select public.campus_storage_can_insert(p_name)
     and not exists (
       select 1 from public.campus_checkin_photos p
        where p.path = p_name or p.thumb_path = p_name
     )
$$;

revoke all on function public.campus_storage_team_id(text) from public, anon, authenticated;
revoke all on function public.campus_storage_can_read(text) from public, anon, authenticated;
revoke all on function public.campus_storage_can_insert(text) from public, anon, authenticated;
revoke all on function public.campus_storage_can_delete(text) from public, anon, authenticated;
grant execute on function public.campus_storage_team_id(text) to authenticated;
grant execute on function public.campus_storage_can_read(text) to authenticated;
grant execute on function public.campus_storage_can_insert(text) to authenticated;
grant execute on function public.campus_storage_can_delete(text) to authenticated;

drop policy if exists campus_checkins_object_read on storage.objects;
create policy campus_checkins_object_read on storage.objects for select to authenticated
  using (bucket_id = 'campus-checkins' and public.campus_storage_can_read(name));

drop policy if exists campus_checkins_object_insert on storage.objects;
create policy campus_checkins_object_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'campus-checkins' and public.campus_storage_can_insert(name));

-- 校园桶不开放 UPDATE：提交后的图片不可被原路覆盖。
drop policy if exists campus_checkins_object_update on storage.objects;

-- 前端只能删除自己上传的对象；跨成员和团队的清理由 Vault/pg_net worker 完成。
drop policy if exists campus_checkins_object_delete on storage.objects;
create policy campus_checkins_object_delete on storage.objects for delete to authenticated
  using (bucket_id = 'campus-checkins' and public.campus_storage_can_delete(name));
