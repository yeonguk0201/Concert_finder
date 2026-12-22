-- Only recheck previously approved IDs. The original publication receipt remains immutable.
create function public.service_due_artist_videos() returns jsonb
language sql stable security definer set search_path='' as $$
 select coalesce(jsonb_agg(jsonb_build_object(
   'bandId',p.band_id,'version',p.updated_at,'id',v->>'id','channelId',v->>'channelId'
 ) order by (v->>'checkedAt')::timestamptz,p.band_id),'[]'::jsonb)
 from private.artist_profile_content p join public.bands b on b.id=p.band_id
 cross join lateral jsonb_array_elements((p.content->'music') || (p.content->'live')) v
 where coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb->>'role'='service_role'
 and not p.locked and b.curation_status='approved' and b.musicbrainz_id=p.musicbrainz_id
 and b.updated_at=p.source_version and (v->>'checkedAt')::timestamptz<=now()-interval '5 days';
$$;

create function public.service_refresh_artist_videos(target_band_id uuid, expected_version timestamptz, verified jsonb)
returns timestamptz language plpgsql security definer set search_path='' as $$
declare
 b public.bands;
 p private.artist_profile_content;
 stamp timestamptz;
 kind text;
 item jsonb;
 proof jsonb;
 refreshed int := 0;
 idx int;
begin
 if coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb->>'role' is distinct from 'service_role'
 then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
 if jsonb_typeof(verified) is distinct from 'array' or jsonb_array_length(verified) not between 1 and 12
 then raise exception 'INVALID_VERIFICATION'; end if;
 select * into b from public.bands where id=target_band_id for update;
 select * into p from private.artist_profile_content where band_id=target_band_id for update;
 if not found or p.locked or p.updated_at is distinct from expected_version
   or b.curation_status is distinct from 'approved' or b.musicbrainz_id is distinct from p.musicbrainz_id
   or b.updated_at is distinct from p.source_version then raise exception 'PROFILE_EDIT_CONFLICT'; end if;
 stamp:=clock_timestamp();
 foreach kind in array array['music','live'] loop
  idx:=0;
  for item in select value from jsonb_array_elements(p.content->kind) loop
   select value into proof from jsonb_array_elements(verified)
    where value->>'id'=item->>'id' and value->>'channelId'=item->>'channelId'
      and value->>'privacyStatus'='public' and length(trim(value->>'publisher')) between 1 and 200;
   if found and (item->>'checkedAt')::timestamptz<=stamp-interval '5 days' then
    p.content:=jsonb_set(p.content,array[kind,idx::text],item || jsonb_build_object(
      'checkedAt',stamp,'publisher',proof->>'publisher'));
    refreshed:=refreshed+1;
   end if;
   idx:=idx+1;
  end loop;
 end loop;
 if refreshed<>jsonb_array_length(verified) then raise exception 'INVALID_VERIFICATION'; end if;
 update private.artist_profile_content set content=p.content,updated_at=stamp where band_id=target_band_id;
 update public.catalog_signal set revision=revision+1 where id=1;
 return stamp;
end $$;

revoke all on function public.service_due_artist_videos(),public.service_refresh_artist_videos(uuid,timestamptz,jsonb) from public,anon,authenticated;
grant execute on function public.service_due_artist_videos(),public.service_refresh_artist_videos(uuid,timestamptz,jsonb) to service_role;
