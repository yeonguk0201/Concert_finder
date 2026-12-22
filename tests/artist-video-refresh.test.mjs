import test from 'node:test'
import assert from 'node:assert/strict'
import { refreshVideos } from '../scripts/refresh-artist-videos.mjs'

test('only public matching uploads are renewed, with independent readback and batches', async () => {
  const rows = Array.from({ length: 52 }, (_, i) => ({
    bandId: String(Math.floor(i/10)), id: String(i), channelId: 'expected', version: 'v1',
  }))
  const sizes = []
  const writes = new Map()
  const stamp = new Date().toISOString()
  const client = { async rpc(name, args) {
    if (name === 'service_due_artist_videos') return { data: rows }
    if (name === 'service_record_video_failures') {
      assert.deepEqual(Object.values(args.failures), ['unavailable','unavailable','unavailable'])
      return {}
    }
    if (name === 'service_refresh_artist_videos') {
      if (args.target_band_id === '1') return { error: { message: 'PROFILE_EDIT_CONFLICT' } }
      writes.set(args.target_band_id, args.verified)
      return { data: stamp }
    }
    return { data: { live: writes.get(args.target_band_id).map(v => ({ ...v, checkedAt: stamp })) } }
  } }
  const result = await refreshVideos(client, 'secret', async url => {
    const ids = url.searchParams.get('id').split(',')
    sizes.push(ids.length)
    return Response.json({ items: ids.filter(id => id !== '0').map(id => ({
      id, snippet: { channelId: id === '1' ? 'other' : 'expected', channelTitle: 'publisher' },
      status: { privacyStatus: id === '2' ? 'private' : 'public' },
    })) })
  })
  assert.deepEqual(sizes, [50, 2])
  assert.equal(result.refreshed, 39)
  assert.deepEqual(result.failures.map(f => f.code), ['NOT_RETURNED','CHANNEL_INVALID','NOT_PUBLIC','PROFILE_EDIT_CONFLICT'])
  assert.equal(writes.get('0')[0].id, '3')
})

test('provider failure never extends timestamps', async () => {
  let calls = 0
  const client = { rpc() { calls++; return { data: [{ id: 'a', bandId: 'b' }] } } }
  const result = await refreshVideos(client, 'secret', async () => new Response(null, { status: 403 }))
  assert.equal(calls, 1)
  assert.equal(result.failures[0].code, 'YOUTUBE_HTTP_403')
})

test('outages and quota limits record failure without writing verification', async () => {
  for (const provider of [
    () => { throw new Error('timeout') },
    () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 429 }),
    () => Response.json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, { status: 403 }),
  ]) {
    const calls = []
    const client = { rpc(name, args) {
      if (name === 'service_due_artist_videos') return { data: [{ id: 'a', bandId: 'b', version: 'v' }] }
      calls.push([name, args.failures?.a, args.expected_version])
      return {}
    } }
    const result = await refreshVideos(client, 'secret', provider)
    assert.equal(result.refreshed, 0)
    assert.deepEqual(calls, [['service_record_video_failures', 'outage', 'v']])
  }
})
