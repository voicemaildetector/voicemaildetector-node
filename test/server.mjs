// A stand-in for the API, speaking its wire format: REST /v1/detect and the /v1/stream WebSocket.
// It decides by loudness: a frame louder than the threshold means a machine.
import {createServer} from 'node:http'
import {WebSocketServer} from 'ws'

export const KEY = 'vd_test_key'
const LOUD = 0x40

export function loud(bytes) {
  return Uint8Array.from({length: bytes}, () => LOUD + 0x20)
}
export function quiet(bytes) {
  return new Uint8Array(bytes).fill(0x10)
}

function fail(res, status, error, message) {
  res.writeHead(status, {'content-type': 'application/json'})
  res.end(JSON.stringify({error, message}))
}

export async function startServer({refuse} = {}) {
  const seen = {userAgents: [], queries: [], frames: [], ends: 0}
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    seen.userAgents.push(req.headers['user-agent'])
    seen.queries.push(url.search)
    if (req.headers.authorization !== `Bearer ${KEY}`) return fail(res, 401, 'unauthorized', 'invalid API key')
    if (refuse) return fail(res, refuse.status, refuse.error, refuse.message)
    if (req.method === 'POST' && url.pathname === '/v1/detect') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = Buffer.concat(chunks)
      if (body.length === 0) return fail(res, 400, 'bad_audio', 'no audio')
      const machine = body.some(b => b > LOUD)
      const verdict = machine ? 'machine' : 'human'
      res.writeHead(200, {'content-type': 'application/json'})
      return res.end(JSON.stringify({verdict, results: [{verdict, stage: 'decision', at_ms: 3250}], audio_ms: 3250}))
    }
    fail(res, 404, 'bad_request', 'not found')
  })
  const wss = new WebSocketServer({noServer: true})
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x')
    seen.userAgents.push(req.headers['user-agent'])
    seen.queries.push(url.search)
    const reject = (status, error, message) => {
      const body = JSON.stringify({error, message})
      socket.end(`HTTP/1.1 ${status} X\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`)
    }
    if (req.headers.authorization !== `Bearer ${KEY}`) return reject(401, 'unauthorized', 'invalid API key')
    if (refuse) return reject(refuse.status, refuse.error, refuse.message)
    if (!url.searchParams.get('encoding')) return reject(400, 'bad_request', 'streams need ?encoding=pcm16, mulaw or alaw')
    wss.handleUpgrade(req, socket, head, ws => {
      ws.send(JSON.stringify({type: 'ready'}))
      let heard = 0
      let decided = false
      const decide = (verdict, reason) => {
        ws.send(JSON.stringify({type: 'result', verdict, stage: 'decision', at_ms: heard}))
        ws.send(JSON.stringify({type: 'done', audio_ms: heard}))
        ws.close(1000, reason)
        decided = true
      }
      ws.on('message', (data, binary) => {
        if (decided) return
        if (!binary) {
          if (JSON.parse(data.toString()).type === 'end') {
            seen.ends++
            decide('unknown', 'end of audio')
          }
          return
        }
        seen.frames.push(data.length)
        if (url.searchParams.get('drop') === '1') return ws.terminate()
        heard += data.length / 8
        if (data.some(b => b > LOUD)) decide('machine', 'verdict given')
        else if (heard >= Number(url.searchParams.get('decision_timeout_ms') ?? 2500)) decide('human', 'verdict given')
      })
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const {port} = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise(resolve => {
      for (const c of wss.clients) c.terminate()
      server.closeAllConnections()
      server.close(resolve)
    })
  }
}
