import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {VoicemailDetector, VoicemailDetectorError, MAX_FRAME_BYTES, SAMPLE_RATES} from '../dist/index.js'
import {KEY, loud, quiet, startServer} from './server.mjs'

const client = url => new VoicemailDetector({apiKey: KEY, baseUrl: url})

test('a key is required', () => {
  const saved = process.env.VD_API_KEY
  delete process.env.VD_API_KEY
  try {
    assert.throws(() => new VoicemailDetector(), {code: 'unauthorized'})
  } finally {
    if (saved !== undefined) process.env.VD_API_KEY = saved
  }
})

test('detect sends a file and maps the answer', async t => {
  const api = await startServer()
  t.after(api.close)
  const vd = new VoicemailDetector({apiKey: KEY, baseUrl: `${api.url}/`, userAgent: 'my-dialer/2.3'})
  const r = await vd.detect(loud(800), {encoding: 'mulaw', decisionTimeoutMs: 5000})
  assert.deepEqual(r, {verdict: 'machine', results: [{verdict: 'machine', stage: 'decision', atMs: 3250}], audioMs: 3250})
  assert.equal(api.seen.queries[0], '?encoding=mulaw&decision_timeout_ms=5000')
  assert.match(api.seen.userAgents[0], /^voicemaildetector-node\/\S+ node\/\S+ my-dialer\/2\.3$/)

  const dir = await mkdtemp(join(tmpdir(), 'vd-'))
  await writeFile(join(dir, 'call.ulaw'), quiet(800))
  assert.equal((await vd.detect(join(dir, 'call.ulaw'), {encoding: 'mulaw'})).verdict, 'human')
  assert.equal((await vd.detect(new Blob([loud(80)]), {encoding: 'mulaw'})).verdict, 'machine')
})

test('detect turns API errors into VoicemailDetectorError', async t => {
  const api = await startServer()
  t.after(api.close)
  await assert.rejects(new VoicemailDetector({apiKey: 'vd_wrong', baseUrl: api.url}).detect(quiet(10)), err => {
    assert.ok(err instanceof VoicemailDetectorError)
    assert.equal(err.code, 'unauthorized')
    assert.equal(err.status, 401)
    assert.equal(err.retryable, false)
    return true
  })
  await assert.rejects(client(api.url).detect(new Uint8Array(0)), {code: 'bad_audio', status: 400})
  await assert.rejects(client(api.url).detect(new Uint8Array((8 << 20) + 1)), {code: 'too_large'})
})

for (const [status, error] of [[402, 'payment_required'], [429, 'too_many_calls'], [503, 'busy']]) {
  test(`a ${error} refusal reaches both transports`, async t => {
    const api = await startServer({refuse: {status, error, message: 'refused'}})
    t.after(api.close)
    await assert.rejects(client(api.url).detect(quiet(10)), {code: error, status, retryable: error === 'busy'})
    const call = client(api.url).stream({encoding: 'mulaw'})
    await assert.rejects(call.verdict, {code: error, status, message: 'refused'})
    await assert.rejects(call.ended, {code: error})
    assert.equal(call.state, 'closed')
  })
}

test('an unreachable API is a retryable connection error', async () => {
  await assert.rejects(client('http://127.0.0.1:9').detect(quiet(10)), {code: 'connection', retryable: true})
  const call = client('http://127.0.0.1:9').stream({encoding: 'mulaw'})
  await assert.rejects(call.ended, {code: 'connection', retryable: true})
})

test('a stream holds frames until it opens, then gives the verdict', async t => {
  const api = await startServer()
  t.after(api.close)
  const seen = []
  const call = client(api.url).stream({encoding: 'mulaw', watchMs: 0, onResult: r => seen.push(r)})
  let ready = false
  call.on('ready', () => (ready = true))
  assert.equal(call.state, 'connecting')
  for (let i = 0; i < 10; i++) call.send(quiet(160))
  call.send(loud(160).buffer)
  const verdict = await call.verdict
  assert.deepEqual(verdict, {verdict: 'machine', stage: 'decision', atMs: 220})
  assert.deepEqual(await call.ended, {audioMs: 220, reason: 'verdict given'})
  assert.ok(ready)
  assert.deepEqual(seen, [verdict])
  assert.deepEqual(call.results, [verdict])
  assert.equal(api.seen.queries.at(-1), '?encoding=mulaw&watch_ms=0')
  assert.equal(api.seen.frames.length, 11)
  call.send(quiet(160))
  assert.equal(api.seen.frames.length, 11)
})

test('the sample rate goes along only when it is set', async t => {
  const api = await startServer()
  t.after(api.close)
  const vd = new VoicemailDetector({apiKey: KEY, baseUrl: api.url})
  await vd.detect(loud(1600), {encoding: 'pcm16', sampleRate: 16000})
  assert.equal(api.seen.queries.at(-1), '?encoding=pcm16&sample_rate=16000')
  await vd.detect(loud(800), {encoding: 'mulaw'})
  assert.equal(api.seen.queries.at(-1), '?encoding=mulaw')
  const call = vd.stream({encoding: 'pcm16', sampleRate: 48000, watchMs: 0})
  call.end()
  await call.ended.catch(() => {})
  assert.equal(api.seen.queries.at(-1), '?encoding=pcm16&sample_rate=48000&watch_ms=0')
  assert.deepEqual([...SAMPLE_RATES], [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000])
})

test('end closes the stream and still delivers the last result', async t => {
  const api = await startServer()
  t.after(api.close)
  const call = client(api.url).stream({encoding: 'pcm16'})
  call.send(quiet(320))
  call.end()
  call.send(quiet(320))
  const got = []
  for await (const r of call) got.push(r.verdict)
  assert.deepEqual(got, ['unknown'])
  assert.equal((await call.ended).reason, 'end of audio')
  assert.equal(api.seen.ends, 1)
  assert.equal(api.seen.frames.length, 1)
})

test('large frames are split to fit one message', async t => {
  const api = await startServer()
  t.after(api.close)
  const call = client(api.url).stream({encoding: 'mulaw', decisionTimeoutMs: 30000})
  call.send(quiet(MAX_FRAME_BYTES * 2 + 10))
  call.end()
  await call.ended
  assert.deepEqual(api.seen.frames, [MAX_FRAME_BYTES, MAX_FRAME_BYTES, 10])
})

test('close drops a stream at once', async t => {
  const api = await startServer()
  t.after(api.close)
  const call = client(api.url).stream({encoding: 'mulaw'})
  call.send(quiet(160))
  call.close()
  assert.equal(await call.verdict, null)
  assert.deepEqual(await call.ended, {audioMs: 0, reason: 'closed by the client'})
})

test('a dropped stream fails with a connection error, and emits it to listeners', async t => {
  const api = await startServer()
  t.after(api.close)
  const {Stream} = await import('../dist/index.js')
  const call = new Stream(`${api.url.replace('http', 'ws')}/v1/stream?encoding=mulaw&drop=1`, {authorization: `Bearer ${KEY}`}, {encoding: 'mulaw'})
  const errors = []
  call.on('error', e => errors.push(e.code))
  call.send(quiet(160))
  await assert.rejects(call.ended, {code: 'connection'})
  await assert.rejects(async () => {
    for await (const _ of call);
  }, {code: 'connection'})
  assert.deepEqual(errors, ['connection'])
})

test('a refused stream without an encoding says why', async t => {
  const api = await startServer()
  t.after(api.close)
  const call = new (await import('../dist/index.js')).Stream(`${api.url.replace('http', 'ws')}/v1/stream`, {authorization: `Bearer ${KEY}`}, {})
  await assert.rejects(call.ended, {code: 'bad_request', message: 'streams need ?encoding=pcm16, mulaw or alaw'})
})

test('VERSION matches package.json', async () => {
  const {VERSION} = await import('../dist/index.js')
  const pkg = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(VERSION, pkg.version)
})

test('verifyWebhook accepts our signature and refuses the rest', async () => {
  const {verifyWebhook} = await import('../dist/index.js')
  const {createHmac} = await import('node:crypto')
  const body = 'CallSid=CA1&AnsweredBy=machine_start'
  const t = 1_800_000_000
  const header = `t=${t},v1=${createHmac('sha256', KEY).update(`${t}.${body}`).digest('hex')}`
  assert.equal(verifyWebhook(body, header, {apiKey: KEY, now: t + 10}), true)
  assert.equal(verifyWebhook(Buffer.from(body), header, {apiKey: KEY, now: t}), true)
  assert.equal(verifyWebhook(body + 'x', header, {apiKey: KEY, now: t}), false)
  assert.equal(verifyWebhook(body, header, {apiKey: 'vd_other', now: t}), false)
  assert.equal(verifyWebhook(body, header, {apiKey: KEY, now: t + 301}), false)
  assert.equal(verifyWebhook(body, undefined, {apiKey: KEY, now: t}), false)
  assert.equal(verifyWebhook(body, 't=1,v1=zz', {apiKey: KEY, now: 1}), false)
})
