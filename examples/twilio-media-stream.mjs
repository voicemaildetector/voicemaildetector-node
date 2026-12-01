// A relay for Twilio Media Streams: Twilio sends the callee's audio here, this sends it on to
// Voicemail Detector, and a machine is hung up through Twilio's REST API. The call itself never
// waits: start the stream before the call's own TwiML.
//
//   <Response>
//     <Start><Stream url="wss://your-host/twilio" track="inbound_track" /></Start>
//     ...the call's TwiML, which runs right away...
//   </Response>
//
// VD_API_KEY, TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN come from the environment.
import {WebSocketServer} from 'ws'
import {VoicemailDetector} from 'voicemaildetector'

const vd = new VoicemailDetector()
const {TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: token} = process.env

async function hangUp(callSid) {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls/${callSid}.json`
  const auth = Buffer.from(`${sid}:${token}`).toString('base64')
  const response = await fetch(url, {method: 'POST', headers: {authorization: `Basic ${auth}`}, body: new URLSearchParams({Status: 'completed'})})
  if (!response.ok) throw new Error(`Twilio answered ${response.status}`)
}

const server = new WebSocketServer({port: Number(process.env.PORT ?? 8080), path: '/twilio'})
server.on('connection', socket => {
  let call = null
  socket.on('message', raw => {
    const msg = JSON.parse(raw.toString())
    if (msg.event === 'start') {
      const callSid = msg.start.callSid
      call = vd.stream({encoding: 'mulaw'})
      call.on('result', r => {
        console.log(callSid, r.verdict, r.atMs)
        if (r.verdict === 'machine') hangUp(callSid).catch(err => console.error(callSid, 'hang-up failed:', err.message))
      })
      call.ended.catch(err => console.error(callSid, err.code, err.message))
    } else if (msg.event === 'media') {
      call?.send(Buffer.from(msg.media.payload, 'base64'))
    } else if (msg.event === 'stop') {
      call?.end()
    }
  })
  socket.on('close', () => call?.end())
})
