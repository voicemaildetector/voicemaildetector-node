# Voicemail Detector for Node.js

Answering machine detection for outbound calls and voice AI. Send the callee's audio and get back
`human`, `machine` or `unknown`, usually within 2.5 to 4.5 seconds of the answer. The call never
waits for the verdict: your agent or voice AI talks from the first second, and you hang up on
machines when the verdict arrives.

- Live calls over a WebSocket, recordings over REST.
- Mono G.711 µ-law, A-law or 16-bit PCM: 8 kHz from telephone trunks, or up to 48 kHz from a
  browser (WebRTC) or a voice AI pipeline, at whatever rate you have it.
- Typed errors with a `retryable` flag. One dependency (`ws`). Node.js 22 or newer.

Get an API key at [voicemaildetector.com](https://voicemaildetector.com/dashboard/key): 500 calls
a month are free.

## Install

```sh
npm install voicemaildetector
```

## A live call

Open one stream per call when it is answered, send the callee's audio as it arrives and end the
stream when the call is over. Frames sent before the connection opens are held and sent once it
does.

```js
import {VoicemailDetector} from 'voicemaildetector'

const vd = new VoicemailDetector() // reads VD_API_KEY

const call = vd.stream({encoding: 'mulaw'})
call.on('result', result => {
  if (result.verdict === 'machine') hangUp()
})

media.on('frame', frame => call.send(frame)) // the callee's audio, 20 ms frames
media.on('end', () => call.end())
```

`await call.verdict` gives the first decision, or `null` if the stream ended without one, and
`await call.ended` resolves once the server is done with the call. `for await (const result of
call)` iterates every result.

A call can get two results: the `decision`, and later an `after_human` machine result when a
machine shows up after a human verdict, for example a greeting that starts after a pause. Keep
sending audio for `watchMs` after a human verdict to get it.

## Wideband audio: WebRTC and voice AI

Browsers and voice AI pipelines usually hand you the callee's audio at 16, 24 or 48 kHz. Send it
at that rate, as 16-bit PCM, and say which; the API takes care of the rest. Do not resample it
yourself.

```js
const call = vd.stream({encoding: 'pcm16', sampleRate: 48000})

// Float samples, such as a browser's AudioWorklet gives, become 16-bit PCM like this:
function pcm16(samples /* Float32Array */) {
  const out = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) out[i] = Math.max(-1, Math.min(1, samples[i])) * 0x7fff
  return out
}
call.send(new Uint8Array(pcm16(frame).buffer))
```

In a browser, send the audio through your own server: the API key never belongs in a web page.

## A recording

```js
const result = await vd.detect('call-0193.wav')
console.log(result.verdict) // 'machine'
```

`detect` takes a file path, a `Uint8Array`, an `ArrayBuffer` or a `Blob`, up to 8 MiB. A WAV file
carries its own format and rate; raw audio needs `encoding`, and `sampleRate` when it is not 8000.

## Options

```js
new VoicemailDetector({
  apiKey: 'vd_…',       // default: VD_API_KEY
  baseUrl: '…',         // default: VD_API_URL, then https://api.voicemaildetector.com
  timeoutMs: 60000,     // for detect
  userAgent: 'my-dialer/2.3'
})

vd.stream({
  encoding: 'mulaw',        // 'mulaw', 'alaw' or 'pcm16'; required for streams
  sampleRate: 8000,         // Hz: 8000 (default), 11025, 12000, 16000, 22050, 24000, 32000, 44100 or 48000
  decisionTimeoutMs: 6000,  // the most audio heard before the first verdict, 3000 to 30000
  watchMs: 30000,           // how long to keep listening after a human verdict, up to 60000
  onResult: result => {}
})
```

`detect` takes the same `encoding`, `sampleRate`, `decisionTimeoutMs` and `watchMs`, plus an `AbortSignal` as
`signal`.

## Results

```js
{verdict: 'machine', stage: 'decision', atMs: 4500}
```

| field | values |
|---|---|
| `verdict` | `human`, `machine` or `unknown` (no voice was heard before the timeout or the end of the audio) |
| `stage` | `decision` for the first verdict, `after_human` when a later result overturns `human` |
| `atMs` | milliseconds of audio heard, from the answer, when the result was given |

## Errors

Every failure is a `VoicemailDetectorError` with a `code`, the HTTP `status` when there was one,
and `retryable`. On a stream, a failure rejects `verdict` and `ended`, ends the iteration with the
error and is emitted as `error` when something listens to it.

| code | when | retryable |
|---|---|---|
| `unauthorized` | the API key is missing, revoked or malformed | no |
| `payment_required` | the account has no calls left | no |
| `too_many_calls` | the account is at its limit of calls at once | no |
| `busy` | the API is at capacity; the next call will likely go through | yes |
| `not_ready` | the API is starting | yes |
| `bad_request`, `bad_audio`, `too_large` | the request or its audio was refused | no |
| `connection`, `timeout` | the network failed or the API did not answer in time | yes |
| `internal` | the API failed | yes |

A refused call is refused at once and never queued, so your dialer can fall back right away.

## Twilio and Telnyx, without a relay

Twilio Media Streams and Telnyx media streaming can send the call's audio straight to Voicemail
Detector, which posts the verdict to your app as a webhook shaped like the platform's own
answering machine detection (`AnsweredBy=machine_start` for Twilio,
`call.machine.detection.ended` for Telnyx). Guide: https://voicemaildetector.com/docs/twilio-telnyx

Every webhook is signed with your API key. Check it on the raw body before acting on it:

```js
import {verifyWebhook} from 'voicemaildetector'

// body: the raw request body as a string or Buffer, before any parsing
if (!verifyWebhook(body, req.headers['x-vd-signature'])) return res.writeHead(401).end()
```

## Examples

- [detect-file.mjs](examples/detect-file.mjs): a recording.
- [stream-wav.mjs](examples/stream-wav.mjs): a WAV played as a live call.
- [twilio-media-stream.mjs](examples/twilio-media-stream.mjs): a relay for Twilio Media Streams
  that hangs up on machines, for when you want the audio to pass through your own server.
- [telnyx-media-stream.mjs](examples/telnyx-media-stream.mjs): the same for Telnyx.

On Asterisk or Vicidial, the [connector](https://github.com/voicemaildetector/connector) replaces
`AMD()` with one line of dialplan.

## More

- API reference: https://voicemaildetector.com/docs
- Python: https://github.com/voicemaildetector/voicemaildetector-python
- Security: [SECURITY.md](SECURITY.md)

Apache-2.0.
