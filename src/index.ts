import {createHmac, timingSafeEqual} from 'node:crypto'
import {EventEmitter} from 'node:events'
import {readFile} from 'node:fs/promises'
import WebSocket from 'ws'

export const VERSION = '0.3.2'
export const DEFAULT_API_URL = 'https://api.voicemaildetector.com'

/** How the audio is encoded: mono G.711 µ-law, G.711 A-law or 16-bit little-endian PCM. */
export type Encoding = 'mulaw' | 'alaw' | 'pcm16'
/** The rates the API takes, in Hz. Telephone audio is 8000; browsers and voice AI often use 16000 or 48000. */
export const SAMPLE_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000] as const
export type SampleRate = (typeof SAMPLE_RATES)[number]
/** Who answered. `unknown` means no voice was heard before the timeout or the end of the audio. */
export type Verdict = 'human' | 'machine' | 'unknown'
/** `decision` is the first verdict on a call; `after_human` overturns a human verdict later on. */
export type Stage = 'decision' | 'after_human'

export interface Result {
  verdict: Verdict
  stage: Stage
  /** Milliseconds of audio heard, from the answer, when the result was given. */
  atMs: number
}

export interface DetectResult {
  /** The last word: the `after_human` result when there is one, otherwise the decision. */
  verdict: Verdict
  results: Result[]
  /** Milliseconds of audio analysed. */
  audioMs: number
}

export interface StreamEnd {
  /** Milliseconds of audio heard over the whole stream. */
  audioMs: number
  /** Why the stream ended, as the server put it, such as "verdict given" or "end of audio". */
  reason: string
}

export type ErrorCode =
  | 'unauthorized'
  | 'bad_request'
  | 'bad_audio'
  | 'too_large'
  | 'payment_required'
  | 'too_many_calls'
  | 'busy'
  | 'not_ready'
  | 'internal'
  | 'connection'
  | 'timeout'

const RETRYABLE: ReadonlySet<ErrorCode> = new Set(['busy', 'not_ready', 'internal', 'connection', 'timeout'])

/**
 * Every failure, from the API or from the network. `code` is the API's error code, or
 * `connection` and `timeout` for the network; `status` is the HTTP status when there was one.
 */
export class VoicemailDetectorError extends Error {
  readonly code: ErrorCode
  readonly status: number | undefined
  /** True when the same request can succeed if sent again shortly. */
  readonly retryable: boolean

  constructor(code: ErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'VoicemailDetectorError'
    this.code = code
    this.status = status
    this.retryable = RETRYABLE.has(code)
  }
}

export interface ClientOptions {
  /** Defaults to the VD_API_KEY environment variable. */
  apiKey?: string
  /** Defaults to VD_API_URL, then https://api.voicemaildetector.com. */
  baseUrl?: string
  /** How long a whole-file request may take, in milliseconds. Defaults to 60000. */
  timeoutMs?: number
  /** Appended to the User-Agent, for example "my-dialer/2.3". */
  userAgent?: string
}

export interface CallOptions {
  /** Required for raw audio and for streams. A WAV file carries its own. */
  encoding?: Encoding
  /** The rate of raw audio and streams, in Hz, as you have it. The API defaults to 8000. A WAV file carries its own. */
  sampleRate?: SampleRate
  /** The most audio heard before the first verdict, 3000 to 30000 ms. The API defaults to 6000. */
  decisionTimeoutMs?: number
  /** How long to keep listening after a human verdict, up to 60000 ms. */
  watchMs?: number
}

export interface DetectOptions extends CallOptions {
  signal?: AbortSignal
}

export interface StreamOptions extends CallOptions {
  encoding: Encoding
  /** Called for every result, in order. */
  onResult?: (result: Result) => void
}

export type Audio = string | Uint8Array | ArrayBuffer | Blob

/** The most audio one request takes, and the most one stream message takes. */
export const MAX_FILE_BYTES = 8 << 20
export const MAX_FRAME_BYTES = 64 << 10
const CONNECT_TIMEOUT_MS = 10_000

export class VoicemailDetector {
  readonly #key: string
  readonly #base: string
  readonly #timeoutMs: number
  readonly #userAgent: string

  constructor(options: ClientOptions = {}) {
    const key = options.apiKey ?? process.env.VD_API_KEY
    if (!key) throw new VoicemailDetectorError('unauthorized', 'no API key: pass apiKey or set VD_API_KEY')
    this.#key = key
    this.#base = (options.baseUrl ?? process.env.VD_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, '')
    this.#timeoutMs = options.timeoutMs ?? 60_000
    this.#userAgent = [`voicemaildetector-node/${VERSION}`, `node/${process.versions.node}`, options.userAgent].filter(Boolean).join(' ')
  }

  /**
   * Sends a whole recording, up to 8 MiB, and returns its verdict. A string is read as a file path.
   * WAV files carry their own format and rate; raw audio needs `encoding`, and `sampleRate` when it is not 8000.
   */
  async detect(audio: Audio, options: DetectOptions = {}): Promise<DetectResult> {
    const body = await bytes(audio)
    if (body.byteLength > MAX_FILE_BYTES) {
      throw new VoicemailDetectorError('too_large', `send at most ${MAX_FILE_BYTES} bytes of audio per request`)
    }
    const signals = [AbortSignal.timeout(this.#timeoutMs), options.signal].filter((s): s is AbortSignal => !!s)
    let response: Response
    try {
      response = await fetch(this.#url('/v1/detect', options), {
        method: 'POST',
        headers: {...this.#headers(), 'content-type': 'application/octet-stream'},
        body,
        signal: AbortSignal.any(signals)
      })
    } catch (err) {
      if (options.signal?.aborted) throw options.signal.reason
      const timedOut = err instanceof Error && err.name === 'TimeoutError'
      throw new VoicemailDetectorError(timedOut ? 'timeout' : 'connection', timedOut ? 'the API did not answer in time' : `could not reach the API: ${describe(err)}`)
    }
    const text = await response.text()
    if (!response.ok) throw apiError(response.status, text)
    const data = JSON.parse(text) as {verdict: Verdict; results: RawResult[]; audio_ms: number}
    return {verdict: data.verdict, results: data.results.map(result), audioMs: data.audio_ms}
  }

  /**
   * Opens a live stream for one call. Send the callee's audio with `send` as it arrives, from the
   * answer on, and call `end` when the call is over. Frames sent before the connection opens are
   * held and sent once it does, so the call never waits for it.
   */
  stream(options: StreamOptions): Stream {
    return new Stream(this.#url('/v1/stream', options).replace(/^http/, 'ws'), this.#headers(), options)
  }

  #headers(): Record<string, string> {
    return {authorization: `Bearer ${this.#key}`, 'user-agent': this.#userAgent}
  }

  #url(path: string, options: CallOptions): string {
    const query = new URLSearchParams()
    if (options.encoding) query.set('encoding', options.encoding)
    if (options.sampleRate !== undefined) query.set('sample_rate', String(options.sampleRate))
    if (options.decisionTimeoutMs !== undefined) query.set('decision_timeout_ms', String(options.decisionTimeoutMs))
    if (options.watchMs !== undefined) query.set('watch_ms', String(options.watchMs))
    const qs = query.toString()
    return `${this.#base}${path}${qs ? `?${qs}` : ''}`
  }
}

type State = 'connecting' | 'open' | 'closed'

export interface StreamEvents {
  ready: []
  result: [Result]
  end: [StreamEnd]
  error: [VoicemailDetectorError]
}

/**
 * One live call. Listen with `on('result')`, iterate with `for await`, or await `verdict` for the
 * first decision and `ended` for the end of the stream. A failure rejects both promises, ends the
 * iteration with the error and, when something listens to it, emits `error`.
 */
export class Stream extends EventEmitter<StreamEvents> {
  /** The first decision, or null when the stream ended without one. */
  readonly verdict: Promise<Result | null>
  /** Resolves once the server is done with the call. */
  readonly ended: Promise<StreamEnd>
  readonly results: Result[] = []

  #ws: WebSocket
  #state: State = 'connecting'
  #pending: Uint8Array[] = []
  #endAsked = false
  #refused = false
  #audioMs = 0
  #decided = false
  #failure: VoicemailDetectorError | null = null
  #settleVerdict!: {resolve: (r: Result | null) => void; reject: (e: Error) => void}
  #settleEnded!: {resolve: (e: StreamEnd) => void; reject: (e: Error) => void}
  #waiters: Array<() => void> = []
  #timer: NodeJS.Timeout

  constructor(url: string, headers: Record<string, string>, options: StreamOptions) {
    super()
    this.verdict = new Promise((resolve, reject) => (this.#settleVerdict = {resolve, reject}))
    this.ended = new Promise((resolve, reject) => (this.#settleEnded = {resolve, reject}))
    this.verdict.catch(() => {})
    this.ended.catch(() => {})
    if (options.onResult) this.on('result', options.onResult)

    this.#ws = new WebSocket(url, {headers, maxPayload: 1 << 20, perMessageDeflate: false})
    this.#timer = setTimeout(() => this.#fail(new VoicemailDetectorError('timeout', 'the stream did not open in time')), CONNECT_TIMEOUT_MS)
    // A refused stream answers like REST: an HTTP status and a JSON error. Read it before closing.
    this.#ws.on('unexpected-response', (request, response) => {
      this.#refused = true
      const chunks: Buffer[] = []
      const refuse = (error: VoicemailDetectorError) => {
        this.#refused = false
        this.#fail(error)
        request.destroy()
      }
      response.on('data', (c: Buffer) => chunks.push(c))
      response.on('end', () => refuse(apiError(response.statusCode ?? 0, Buffer.concat(chunks).toString())))
      response.on('error', () => refuse(new VoicemailDetectorError('connection', 'the stream was refused', response.statusCode)))
    })
    this.#ws.on('open', () => {
      clearTimeout(this.#timer)
      this.#state = 'open'
      for (const frame of this.#pending) this.#ws.send(frame)
      this.#pending = []
      if (this.#endAsked) this.#ws.send(END)
    })
    this.#ws.on('message', (data, binary) => {
      if (!binary) this.#message(data.toString())
    })
    this.#ws.on('error', err => this.#refused || this.#fail(new VoicemailDetectorError('connection', `stream failed: ${describe(err)}`)))
    this.#ws.on('close', (code, reason) => this.#refused || this.#closed(code, reason.toString()))
  }

  /** Whether the stream is still connecting, open, or closed. */
  get state(): State {
    return this.#state
  }

  /**
   * Sends a frame of the callee's audio, of any size; 20 ms is usual. Frames larger than 64 KiB
   * are split. Once the stream has ended or closed, frames are dropped.
   */
  send(frame: Uint8Array | ArrayBuffer): void {
    if (this.#state === 'closed' || this.#endAsked) return
    let data = frame instanceof ArrayBuffer ? new Uint8Array(frame) : frame
    while (data.byteLength > 0) {
      const part = data.subarray(0, MAX_FRAME_BYTES)
      data = data.subarray(MAX_FRAME_BYTES)
      if (this.#state === 'open') this.#ws.send(part)
      else this.#pending.push(part)
    }
  }

  /** Says the call is over. Results that are still due arrive before `ended` resolves. */
  end(): void {
    if (this.#endAsked || this.#state === 'closed') return
    this.#endAsked = true
    if (this.#state === 'open') this.#ws.send(END)
  }

  /** Drops the stream at once, without waiting for results. */
  close(): void {
    if (this.#state === 'closed') return
    this.#finish({audioMs: this.#audioMs, reason: 'closed by the client'})
    this.#ws.terminate()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Result> {
    let next = 0
    for (;;) {
      if (next < this.results.length) {
        yield this.results[next++]
        continue
      }
      if (this.#failure) throw this.#failure
      if (this.#state === 'closed') return
      await new Promise<void>(resolve => this.#waiters.push(resolve))
    }
  }

  #message(text: string): void {
    let msg: {type?: string; verdict?: Verdict; stage?: Stage; at_ms?: number; audio_ms?: number}
    try {
      msg = JSON.parse(text)
    } catch {
      return
    }
    if (msg.type === 'ready') this.emit('ready')
    else if (msg.type === 'result' && msg.verdict && msg.stage) {
      const r = result(msg as RawResult)
      this.#audioMs = Math.max(this.#audioMs, r.atMs)
      this.results.push(r)
      if (r.stage === 'decision' && !this.#decided) {
        this.#decided = true
        this.#settleVerdict.resolve(r)
      }
      this.emit('result', r)
      this.#wake()
    } else if (msg.type === 'done') this.#audioMs = msg.audio_ms ?? this.#audioMs
  }

  #closed(code: number, reason: string): void {
    if (this.#state === 'closed') return
    if (code === 1000) this.#finish({audioMs: this.#audioMs, reason})
    else this.#fail(new VoicemailDetectorError('connection', `the stream closed early (${code}${reason ? `: ${reason}` : ''})`))
  }

  #finish(end: StreamEnd): void {
    clearTimeout(this.#timer)
    this.#state = 'closed'
    this.#pending = []
    this.#settleVerdict.resolve(null)
    this.#settleEnded.resolve(end)
    this.emit('end', end)
    this.#wake()
  }

  #fail(error: VoicemailDetectorError): void {
    if (this.#state === 'closed') return
    clearTimeout(this.#timer)
    this.#state = 'closed'
    this.#pending = []
    this.#failure = error
    this.#settleVerdict.reject(error)
    this.#settleEnded.reject(error)
    if (this.listenerCount('error') > 0) this.emit('error', error)
    this.#ws.terminate()
    this.#wake()
  }

  #wake(): void {
    for (const resolve of this.#waiters.splice(0)) resolve()
  }
}

const END = JSON.stringify({type: 'end'})

type RawResult = {verdict: Verdict; stage: Stage; at_ms: number}

function result(r: RawResult): Result {
  return {verdict: r.verdict, stage: r.stage, atMs: r.at_ms}
}

const CODES: ReadonlySet<string> = new Set(['unauthorized', 'bad_request', 'bad_audio', 'too_large', 'payment_required', 'too_many_calls', 'busy', 'not_ready', 'internal'])

function apiError(status: number, body: string): VoicemailDetectorError {
  let code: ErrorCode = status >= 500 ? 'internal' : 'bad_request'
  let message = `the API answered ${status}`
  try {
    const data = JSON.parse(body) as {error?: string; message?: string}
    if (data.error && CODES.has(data.error)) code = data.error as ErrorCode
    if (data.message) message = data.message
  } catch {
    if (status === 401) code = 'unauthorized'
    else if (status === 402) code = 'payment_required'
    else if (status === 429) code = 'too_many_calls'
    else if (status === 413) code = 'too_large'
  }
  return new VoicemailDetectorError(code, message, status)
}

async function bytes(audio: Audio): Promise<Uint8Array> {
  if (typeof audio === 'string') return readFile(audio)
  if (audio instanceof Uint8Array) return audio
  if (audio instanceof ArrayBuffer) return new Uint8Array(audio)
  return new Uint8Array(await audio.arrayBuffer())
}

function describe(err: unknown): string {
  if (err instanceof Error) return (err.cause instanceof Error ? err.cause.message : '') || err.message
  return String(err)
}

/** The header that signs every webhook Voicemail Detector posts to your app. */
export const SIGNATURE_HEADER = 'x-vd-signature'

export interface VerifyOptions {
  /** The API key the call was sent with. Defaults to VD_API_KEY. */
  apiKey?: string
  /** How old a webhook may be, in seconds. Defaults to 300. */
  toleranceSec?: number
  /** The current time in seconds, for tests. */
  now?: number
}

/**
 * Checks that a webhook came from Voicemail Detector: the X-VD-Signature header is an HMAC-SHA256
 * of "<t>.<raw body>" with your API key. Pass the body exactly as it arrived, before any parsing.
 */
export function verifyWebhook(body: string | Uint8Array, header: string | null | undefined, options: VerifyOptions = {}): boolean {
  const key = options.apiKey ?? process.env.VD_API_KEY
  if (!key || !header) return false
  const t = /(?:^|,)\s*t=(\d+)/.exec(header)?.[1]
  const v1 = /(?:^|,)\s*v1=([0-9a-f]{64})/.exec(header)?.[1]
  if (!t || !v1) return false
  const now = options.now ?? Date.now() / 1000
  if (Math.abs(now - Number(t)) > (options.toleranceSec ?? 300)) return false
  const want = createHmac('sha256', key).update(`${t}.`).update(typeof body === 'string' ? body : Buffer.from(body)).digest()
  return timingSafeEqual(want, Buffer.from(v1, 'hex'))
}
