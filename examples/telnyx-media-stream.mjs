// A relay for Telnyx media streaming: Telnyx sends the callee's audio here, this sends it on to
// Voicemail Detector, and a machine is hung up through Telnyx Call Control. Start the stream when
// the call is answered with stream_url "wss://your-host/telnyx", stream_track "inbound_track" and
// stream_codec "PCMU"; the call goes on at once.
//
// VD_API_KEY and TELNYX_API_KEY come from the environment.
import {WebSocketServer} from 'ws'
import {VoicemailDetector} from 'voicemaildetector'

const vd = new VoicemailDetector()

async function hangUp(callControlId) {
  const response = await fetch(`https://api.telnyx.com/v2/calls/${callControlId}/actions/hangup`, {
    method: 'POST',
    headers: {authorization: `Bearer ${process.env.TELNYX_API_KEY}`, 'content-type': 'application/json'},
    body: '{}'
  })
  if (!response.ok) throw new Error(`Telnyx answered ${response.status}`)
}

const server = new WebSocketServer({port: Number(process.env.PORT ?? 8080), path: '/telnyx'})
server.on('connection', socket => {
  let call = null
  socket.on('message', raw => {
    const msg = JSON.parse(raw.toString())
    if (msg.event === 'start') {
      const id = msg.start.call_control_id
      call = vd.stream({encoding: 'mulaw'})
      call.on('result', r => {
        console.log(id, r.verdict, r.atMs)
        if (r.verdict === 'machine') hangUp(id).catch(err => console.error(id, 'hang-up failed:', err.message))
      })
      call.ended.catch(err => console.error(id, err.code, err.message))
    } else if (msg.event === 'media') {
      call?.send(Buffer.from(msg.media.payload, 'base64'))
    } else if (msg.event === 'stop') {
      call?.end()
    }
  })
  socket.on('close', () => call?.end())
})
