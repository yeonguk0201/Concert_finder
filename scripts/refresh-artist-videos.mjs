import { pathToFileURL } from 'node:url'
import { createClient } from '@supabase/supabase-js'

export async function refreshVideos(client, key, fetcher = fetch) {
  const { data: due, error } = await client.rpc('service_due_artist_videos')
  if (error || !Array.isArray(due)) throw new Error('MANIFEST_FAILED')
  const summary = { due: due.length, refreshed: 0, failures: [] }
  const items = new Map()
  const ids = [...new Set(due.map(row => row.id))]
  for (let start = 0; start < ids.length; start += 50) {
    const batch = ids.slice(start, start + 50)
    const url = new URL('https://www.googleapis.com/youtube/v3/videos')
    url.search = new URLSearchParams({ part: 'snippet,status', id: batch.join(','),
      fields: 'items(id,snippet(channelId,channelTitle),status(privacyStatus))' })
    try {
      const response = await fetcher(url, { headers: { 'X-Goog-Api-Key': key },
        signal: AbortSignal.timeout(20000), redirect: 'error' })
      if (!response.ok) {
        const reason = response.status === 403 ? (await response.json().catch(() => null))?.error?.errors?.[0]?.reason : null
        const outage = response.status >= 500 || [408, 429].includes(response.status)
          || ['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded'].includes(reason)
        for (const id of batch) items.set(id, { failure: 'YOUTUBE_HTTP_' + response.status, outage })
        if (outage && [403, 429].includes(response.status)) {
          for (const id of ids.slice(start + 50)) items.set(id, { failure: 'DEFERRED', outage: true })
        }
        if ([401, 403, 429].includes(response.status)) break
        continue
      }
      const result = await response.json()
      if (!Array.isArray(result.items)) throw new Error('INVALID_RESPONSE')
      for (const item of result.items) if (batch.includes(item.id)) items.set(item.id, item)
      for (const id of batch) if (!items.has(id)) items.set(id, { failure: 'NOT_RETURNED' })
    } catch {
      for (const id of batch) items.set(id, { failure: 'YOUTUBE_REQUEST_FAILED', outage: true })
    }
  }

  for (const [bandId, rows] of Map.groupBy(due, row => row.bandId)) {
    const fail = (code, count) => summary.failures.push({ bandId, code, count, at: new Date().toISOString() })
    const verified = []
    const failures = Object.create(null)
    for (const { id, channelId } of rows) {
      const item = items.get(id)
      if (!item || item.failure) {
        fail(item?.failure ?? 'DEFERRED', 1)
        if (item?.outage) failures[id] = 'outage'
        if (item?.failure === 'NOT_RETURNED') failures[id] = 'unavailable'
      } else if (['private', 'unlisted'].includes(item.status?.privacyStatus)
        || (item.snippet?.channelId && item.snippet.channelId !== channelId)) {
        fail(item.snippet?.channelId && item.snippet.channelId !== channelId ? 'CHANNEL_INVALID' : 'NOT_PUBLIC', 1)
        failures[id] = 'unavailable'
      } else if (item.status?.privacyStatus !== 'public' || !item.snippet?.channelId || !item.snippet.channelTitle?.trim()) {
        fail('INCOMPLETE_RESPONSE', 1)
      } else verified.push({ id, channelId, publisher: item.snippet.channelTitle, privacyStatus: 'public' })
    }
    const failedCount = Object.keys(failures).length
    if (failedCount) {
      try {
        const result = await client.rpc('service_record_video_failures', {
          target_band_id: bandId, expected_version: rows[0].version, failures,
        })
        if (result.error) fail('FAILURE_RECORD_FAILED', failedCount)
      } catch {
        fail('FAILURE_RECORD_FAILED', failedCount)
      }
    }
    if (!verified.length) continue
    try {
      const saved = await client.rpc('service_refresh_artist_videos', {
        target_band_id: bandId, expected_version: rows[0].version, verified,
      })
      if (saved.error || !saved.data) {
        fail(saved.error?.message === 'PROFILE_EDIT_CONFLICT' ? 'PROFILE_EDIT_CONFLICT' : 'WRITE_FAILED', verified.length)
        continue
      }
      const read = await client.rpc('artist_profile_content', { target_band_id: bandId })
      const visible = [...(read.data?.music ?? []), ...(read.data?.live ?? [])]
      const count = verified.filter(v => visible.some(x => x.id === v.id && x.channelId === v.channelId
        && Date.parse(x.checkedAt) === Date.parse(saved.data))).length
      summary.refreshed += count
      if (count !== verified.length) fail('READBACK_FAILED', verified.length - count)
    } catch {
      fail('DATABASE_REQUEST_FAILED', verified.length)
    }
  }
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, YOUTUBE_API_KEY } = process.env
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !YOUTUBE_API_KEY) throw new Error('ENV_REQUIRED')
    const client = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false, autoRefreshToken: false } })
    const summary = await refreshVideos(client, YOUTUBE_API_KEY)
    console.log(JSON.stringify(summary))
    if (summary.failures.length) process.exitCode = 1
  } catch (error) {
    console.error(['ENV_REQUIRED', 'MANIFEST_FAILED'].includes(error.message) ? error.message : 'REFRESH_FAILED')
    process.exitCode = 1
  }
}
