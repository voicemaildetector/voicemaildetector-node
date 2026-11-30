// node examples/stream-wav.mjs call.wav
// Plays an 8 kHz mono 16-bit WAV as if it were a live call: one 20 ms frame every 20 ms.
import {readFile} from 'node:fs/promises'
import {setTimeout as sleep} from 'node:timers/promises'
import {VoicemailDetector} from 'voicemaildetector'

const file = await readFile(process.argv[2])
const audio = file.subarray(file.indexOf('data') + 8)

const vd = new VoicemailDetector()
const call = vd.stream({encoding: 'pcm16'})
call.on('result', r => console.log(`${r.verdict} at ${r.atMs} ms (${r.stage})`))

for (let at = 0; at < audio.length && call.state !== 'closed'; at += 320) {
  call.send(audio.subarray(at, at + 320))
  await sleep(20)
}
call.end()
console.log(await call.ended)
