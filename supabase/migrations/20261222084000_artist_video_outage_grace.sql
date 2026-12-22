-- Failure state is private and scoped to the exact publication and last successful check.
alter table private.artist_profile_content add column video_failures jsonb not null default '{}';

create function public.service_record_video_failures(target_band_id uuid, expected_version timestamptz, failures jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare
 p private.artist_profile_content;
 b public.bands;
 v jsonb;
 reason text;
 statuses jsonb := '{}';
 matched int := 0;
begin
 if coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb->>'role' is distinct from 'service_role'
 then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
 if jsonb_typeof(failures) is distinct from 'object' or failures='{}' then raise exception 'INVALID_FAILURES'; end if;
 select * into b from public.bands where id=target_band_id for update;
 select * into p from private.artist_profile_content where band_id=target_band_id for update;
 if not found or p.locked or p.updated_at is distinct from expected_version
   or b.curation_status is distinct from 'approved' or b.musicbrainz_id is distinct from p.musicbrainz_id
   or b.updated_at is distinct from p.source_version then raise exception 'PROFILE_EDIT_CONFLICT'; end if;
 for v in select value from jsonb_array_elements((p.content->'music') || (p.content->'live')) loop
  reason:=failures->>(v->>'id');
  if reason in ('outage','unavailable') and (v->>'checkedAt')::timestamptz<=now()-interval '5 days' then
   matched:=matched+1;
   -- An outage must never revive an upload previously confirmed unavailable.
   if p.video_failures->(v->>'id') @> jsonb_build_object('source',p.source_key,'checkedAt',v->>'checkedAt','reason','unavailable')
   then reason:='unavailable'; end if;
   statuses:=statuses || jsonb_build_object(v->>'id',jsonb_build_object(
     'source',p.source_key,'checkedAt',v->>'checkedAt','reason',reason));
  elsif p.video_failures ? (v->>'id') then
   statuses:=statuses || jsonb_build_object(v->>'id',p.video_failures->(v->>'id'));
  end if;
 end loop;
 if matched<>(select count(*) from jsonb_object_keys(failures)) then raise exception 'INVALID_FAILURES'; end if;
 if statuses is distinct from p.video_failures then
  update private.artist_profile_content set video_failures=statuses where band_id=target_band_id;
  update public.catalog_signal set revision=revision+1 where id=1;
 end if;
end $$;
revoke all on function public.service_record_video_failures(uuid,timestamptz,jsonb) from public,anon,authenticated;
grant execute on function public.service_record_video_failures(uuid,timestamptz,jsonb) to service_role;

create function private.visible_artist_videos(videos jsonb, failures jsonb, publication text)
returns jsonb language sql stable set search_path='' as $$
 select coalesce(jsonb_agg(v order by pos),'[]'::jsonb)
 from jsonb_array_elements(videos) with ordinality as video(v,pos)
 cross join lateral (select failures->(v->>'id') as f) status
 where (v->>'checkedAt')::timestamptz > now() - case
  when f->>'source'=publication and f->>'checkedAt'=v->>'checkedAt' then
   case when f->>'reason'='outage' then interval '29 days' else interval '0 days' end
  else interval '7 days' end;
$$;
revoke all on function private.visible_artist_videos(jsonb,jsonb,text) from public,anon,authenticated,service_role;

create or replace function public.artist_profile_content(target_band_id uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select (p.content || jsonb_build_object(
  'music',private.visible_artist_videos(p.content->'music',p.video_failures,p.source_key),
  'live',private.visible_artist_videos(p.content->'live',p.video_failures,p.source_key)
 )) - case when b.photo_mode in ('manual','hidden') then 'banner' else '__none__' end
 from private.artist_profile_content p join public.bands b on b.id=p.band_id
 where p.band_id=target_band_id and b.curation_status='approved' and b.musicbrainz_id=p.musicbrainz_id and b.updated_at=p.source_version;
$$;
notify pgrst,'reload schema';
