// node examples/stream-wav.mjs call.wav
// Plays a mono 16-bit WAV, at any rate the API takes, as if it were a live call: one 20 ms frame
// every 20 ms.
import {readFile} from 'node:fs/promises'
import {setTimeout as sleep} from 'node:timers/promises'
import {VoicemailDetector} from 'voicemaildetector'

const file = await readFile(process.argv[2])
let sampleRate, audio
for (let at = 12; at + 8 <= file.length; ) {
  const id = file.toString('ascii', at, at + 4)
  const size = file.readUInt32LE(at + 4)
  if (id === 'fmt ') sampleRate = file.readUInt32LE(at + 12)
  if (id === 'data') audio = file.subarray(at + 8, at + 8 + size)
  at += 8 + size + (size % 2)
}

const vd = new VoicemailDetector()
const call = vd.stream({encoding: 'pcm16', sampleRate})
call.on('result', r => console.log(`${r.verdict} at ${r.atMs} ms (${r.stage})`))

const frame = (sampleRate / 50) * 2
for (let at = 0; at < audio.length && call.state !== 'closed'; at += frame) {
  call.send(audio.subarray(at, at + frame))
  await sleep(20)
}
call.end()
console.log(await call.ended)
