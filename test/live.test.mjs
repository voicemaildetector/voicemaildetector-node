// Runs against a real API when VD_LIVE_WAV points at a recording of a voicemail greeting (mono
// 16-bit WAV, at any rate the API takes). Uses VD_API_KEY and, when set, VD_API_URL.
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {VoicemailDetector} from '../dist/index.js'

const wav = process.env.VD_LIVE_WAV

function parse(file) {
  let sampleRate
  for (let at = 12; at + 8 <= file.length; ) {
    const size = file.readUInt32LE(at + 4)
    const id = file.toString('ascii', at, at + 4)
    if (id === 'fmt ') sampleRate = file.readUInt32LE(at + 12)
    if (id === 'data') return {sampleRate, audio: file.subarray(at + 8, at + 8 + size)}
    at += 8 + size + (size % 2)
  }
  throw new Error('no data chunk')
}

test('a recorded voicemail greeting is a machine, as a file and as a stream', {skip: !wav}, async () => {
  const file = await readFile(wav)
  const vd = new VoicemailDetector()
  const whole = await vd.detect(file)
  assert.equal(whole.verdict, 'machine')

  const {sampleRate, audio} = parse(file)
  const call = vd.stream({encoding: 'pcm16', sampleRate})
  const frame = (sampleRate / 50) * 2
  for (let at = 0; at < audio.length; at += frame) call.send(audio.subarray(at, at + frame))
  call.end()
  const verdict = await call.verdict
  assert.equal(verdict?.verdict, 'machine')
  assert.ok((await call.ended).audioMs > 0)
})
