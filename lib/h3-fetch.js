/**
 * Outbound HTTP/3 router for `globalThis.fetch`.
 *
 * DSH's LLM path resolves `fetch` at call time (`dsh-llm-pi-ai` → pi-ai →
 * openai SDK → `Shims.getDefaultFetch()`), so a process-wide wrapper installed
 * here reaches model requests without changing any provider configuration.
 * Only URLs whose authority is listed in `hosts` are rerouted over QUIC;
 * everything else is handed to the previous fetch untouched.
 *
 * The wrapper must behave like fetch: it returns a real `Response` whose body
 * is a web stream, honors `AbortSignal`, preserves end-to-end headers and
 * falls back to the previous fetch when the QUIC handshake fails (for example
 * behind a network that drops UDP), so a provider that cannot answer over
 * HTTP/3 never becomes unusable.
 *
 * @module @local/dsh-http3/lib/h3-fetch
 */

import { Readable } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { connectAsync } from '@currentspace/http3'

/** Hop-by-hop headers that must not cross a proxy hop. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** Request headers the H3 hop owns instead of forwarding verbatim. */
const REQUEST_OWNED = new Set([...HOP_BY_HOP, 'host', 'content-length', 'accept-encoding'])

/** Request-stream capacity wait for one H3 request; not the response deadline. */
const STREAM_CAPACITY_TIMEOUT_MS = 30_000

/**
 * Normalize configured origins (`host`, `host:port`, or an `https://` URL).
 * @param values - configured host strings.
 * @returns one entry per authority with its connect coordinates.
 * @throws when an entry is not an HTTPS origin.
 */
export function normalizeOrigins(values) {
  const origins = []
  for (const raw of values ?? []) {
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`)
    if (url.protocol !== 'https:') {
      throw new Error(`http3-egress: host ${JSON.stringify(raw)} must use https`)
    }
    if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
      throw new Error(`http3-egress: host ${JSON.stringify(raw)} must be a bare origin without credentials or path`)
    }
    origins.push({
      authority: url.host,
      host: url.hostname,
      port: url.port === '' ? 443 : Number(url.port),
    })
  }
  return origins
}

/**
 * Pick the decompressor for a response content coding.
 * @param encoding - `content-encoding` value, lowercased.
 * @returns a transform stream, or undefined when the coding is unknown.
 */
function decoderFor(encoding) {
  if (encoding === 'gzip' || encoding === 'x-gzip') return createGunzip()
  if (encoding === 'deflate') return createInflate()
  if (encoding === 'br') return createBrotliDecompress()
  return undefined
}

/**
 * Build the header set of one H3 request from a normalized Fetch Request.
 * @param request - normalized request.
 * @param body - materialized request body, when present.
 * @param authority - `:authority` for the H3 request.
 * @param path - origin-form path.
 * @returns pseudo headers and end-to-end headers.
 */
function h3RequestHeaders(request, body, authority, path) {
  const headers = {
    ':method': request.method,
    ':scheme': 'https',
    ':authority': authority,
    ':path': path,
  }
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase()
    if (REQUEST_OWNED.has(lower)) continue
    headers[lower] = value
  }
  if (body !== undefined) headers['content-length'] = String(body.length)
  return headers
}

/**
 * Convert H3 response headers into Fetch response headers.
 * @param raw - headers delivered with the H3 `response` event.
 * @returns fetched headers, hop-by-hop and alternative-service entries removed.
 */
function responseHeadersOf(raw) {
  const headers = new Headers()
  for (const [name, value] of Object.entries(raw)) {
    if (name.startsWith(':')) continue
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower) || lower === 'alt-svc') continue
    if (Array.isArray(value)) for (const item of value) headers.append(lower, String(item))
    else headers.append(lower, String(value))
  }
  return headers
}

/** Request body crossed the configured cap; the caller answers 413. */
class RequestTooLargeError extends Error {}

/**
 * Materialize a request body once so it can be replayed over either transport.
 * A streamed body is cancelled as soon as the cap is crossed instead of being
 * buffered in full first.
 * @param body - the Fetch Request body.
 * @param maxBytes - hard cap for the body size.
 * @returns the bytes, or undefined for a bodyless request.
 * @throws {RequestTooLargeError} when the body exceeds maxBytes.
 */
async function materialize(body, maxBytes) {
  if (body === null || body === undefined) return undefined
  if (typeof body === 'string') {
    const bytes = Buffer.from(body, 'utf8')
    if (bytes.length > maxBytes) throw new RequestTooLargeError()
    return bytes
  }
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
    if (body.byteLength > maxBytes) throw new RequestTooLargeError()
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  }
  if (body instanceof ArrayBuffer) {
    if (body.byteLength > maxBytes) throw new RequestTooLargeError()
    return Buffer.from(body)
  }
  if (ArrayBuffer.isView(body)) {
    if (body.byteLength > maxBytes) throw new RequestTooLargeError()
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  }
  // A web ReadableStream (the usual Request.body) or another async iterable.
  const chunks = []
  let total = 0
  for await (const chunk of body) {
    const bytes = typeof chunk === 'string'
      ? Buffer.from(chunk, 'utf8')
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    total += bytes.length
    if (total > maxBytes) throw new RequestTooLargeError()
    chunks.push(bytes)
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
}

/**
 * Install the outbound HTTP/3 router on `globalThis.fetch`.
 * @param config - plugin config.
 * @param logger - Cordis logger; warnings go here instead of stdout.
 * @returns handle exposing status, uninstall, and a one-shot probe.
 */
export function installH3Fetch(config, logger) {
  const previous = globalThis.fetch
  if (typeof previous !== 'function') {
    throw new Error('http3-egress: global fetch is not available in this Node runtime')
  }
  // Set by uninstall(); a wrapper that another plugin captured as its
  // "original fetch" stays reachable after our effect is disposed.
  let disposed = false

  const origins = new Map()
  for (const origin of normalizeOrigins(config.hosts)) {
    origins.set(origin.authority, {
      authority: origin.authority,
      host: origin.host,
      port: origin.port,
      session: undefined,
      connecting: undefined,
      failedAt: 0,
      requests: 0,
      h3: 0,
      fallbacks: 0,
      failures: 0,
      lastError: undefined,
    })
  }

  const totals = { requests: 0, h3: 0, fallbacks: 0, failures: 0 }
  const fallback = config.fallback !== false
  const mode = config.mode ?? 'eager'
  const connectTimeoutMs = config.connectTimeoutMs ?? 10_000
  const connectAttempts = Math.max(1, config.connectAttempts ?? 2)
  const maxIdleTimeoutMs = config.maxIdleTimeoutMs ?? 300_000
  const retryAfterMs = config.retryAfterMs ?? 60_000
  const maxRequestBytes = config.maxRequestBytes ?? 64 * 1024 * 1024
  const maxInflightRequestBytes = config.maxInflightRequestBytes ?? 128 * 1024 * 1024
  let inflightRequestBytes = 0
  const runtimeMode = config.runtimeMode ?? 'auto'

  /**
   * Readable text for a thrown value.
   * @param error - thrown value.
   * @returns its message, or its string form.
   */
  function errorText(error) {
    if (error instanceof Error && error.message !== '') return error.message
    return String(error)
  }

  /**
   * Configure a session once the handshake resolves.
   * @param state - origin state.
   * @returns a ready client session.
   */
  function connect(state) {
    return (async () => {
      const session = await connectAsync(`${state.host}:${state.port}`, {
        servername: state.host,
        connectTimeoutMs,
        maxIdleTimeoutMs,
        runtimeMode,
      })
      state.session = session
      state.failedAt = 0
      state.lastError = undefined
      session.once('close', () => { if (state.session === session) state.session = undefined })
      session.once('error', error => {
        state.lastError = errorText(error)
        if (state.session === session) state.session = undefined
      })
      return session
    })()
  }

  /**
   * Try the handshake up to `connectAttempts` times. A flaky QUIC path often
   * drops the first handshake and accepts the next one; retrying here keeps
   * the request on QUIC instead of falling through to the TCP/H2 edge.
   * @param state - origin state.
   * @returns a ready client session.
   */
  async function connectWithRetries(state) {
    let lastError
    for (let attempt = 1; attempt <= connectAttempts; attempt += 1) {
      try {
        return await connect(state)
      } catch (error) {
        lastError = error
        state.lastError = errorText(error)
        if (attempt < connectAttempts) await new Promise(resolve => setTimeout(resolve, 500))
      }
    }
    throw lastError ?? new Error('http3-egress: QUIC handshake failed')
  }

  /**
   * Start (or join) the single in-flight handshake for one origin.
   * @param state - origin state.
   * @returns the session, or a rejection after failure or during cooldown.
   */
  function beginConnect(state) {
    if (state.session !== undefined) return Promise.resolve(state.session)
    if (state.connecting !== undefined) return state.connecting
    if (Date.now() - state.failedAt < retryAfterMs) {
      return Promise.reject(new Error('http3-egress: QUIC session is cooling down after a failed handshake'))
    }
    const attempt = connectWithRetries(state)
    state.connecting = attempt.finally(() => { state.connecting = undefined })
    attempt.catch(error => {
      state.failedAt = Date.now()
      state.lastError = errorText(error)
    })
    return state.connecting
  }

  /**
   * Start a handshake in the background, logging a failure once per attempt.
   * @param state - origin state.
   */
  function warm(state) {
    if (state.session !== undefined || state.connecting !== undefined) return
    if (Date.now() - state.failedAt < retryAfterMs) return
    void beginConnect(state).catch(error => {
      logger?.warn?.(`http3-egress: QUIC warm-up for ${state.authority} failed: ${errorText(error)}`)
    })
  }

  /**
   * Send one request over the origin's QUIC session.
   * @param state - origin state.
   * @param request - normalized Fetch request.
   * @param body - materialized body.
   * @returns a Fetch response streaming the H3 response body.
   */
  async function h3Request(state, request, body) {
    const url = new URL(request.url)
    const session = await beginConnect(state)
    const stream = await session.requestAsync(
      h3RequestHeaders(request, body, url.host, `${url.pathname}${url.search}`),
      { timeoutMs: STREAM_CAPACITY_TIMEOUT_MS },
    )

    try {
      let settle
      const responsePromise = new Promise((resolve, reject) => {
        let done = false
        const cleanup = () => {
          stream.off('response', onResponse)
          stream.off('error', onError)
          stream.off('close', onClose)
        }
        const finish = (callback, value) => {
          if (done) return
          done = true
          cleanup()
          callback(value)
        }
        const onResponse = headers => { finish(resolve, headers) }
        const onError = error => { finish(reject, error) }
        // A cancelled or dead QUIC stream may close without an `error` event;
        // without this the caller would wait forever on a lost handshake path.
        const onClose = () => { finish(reject, new Error('HTTP/3 stream closed before response headers')) }
        stream.once('response', onResponse)
        stream.once('error', onError)
        stream.once('close', onClose)
        settle = (error) => { finish(reject, error) }
      })

      const abort = () => {
        try { stream.destroy() } catch { /* already closed */ }
        settle?.(request.signal.reason ?? new Error('request aborted'))
      }
      request.signal.addEventListener('abort', abort, { once: true })
      stream.once('close', () => request.signal.removeEventListener('abort', abort))

      stream.end(body)
      const rawHeaders = await responsePromise
      const status = Number(rawHeaders[':status'])

      const headers = responseHeadersOf(rawHeaders)
      let nodeStream = stream
      const encoding = (headers.get('content-encoding') ?? '').toLowerCase()
      if (encoding !== '' && encoding !== 'identity') {
        const decoder = decoderFor(encoding)
        if (decoder !== undefined) {
          // `accept-encoding` is not forwarded, but a middlebox may compress anyway.
          nodeStream = stream.pipe(decoder)
          headers.delete('content-encoding')
          headers.delete('content-length')
        }
      }

      const bodyless = request.method === 'HEAD' || status === 204 || status === 304
      if (bodyless) stream.resume()
      return new Response(bodyless ? null : Readable.toWeb(nodeStream), { status, headers })
    } catch (error) {
      // Never leave an opened QUIC stream behind when the request is abandoned
      // before a response is handed to the caller.
      try { stream.destroy() } catch { /* already closed */ }
      throw error
    }
  }

  /**
   * Fetch-compatible entry point: reroute configured authorities over HTTP/3.
   * @param input - fetch input.
   * @param init - fetch init.
   * @returns the response from QUIC, the fallback transport, or the original fetch.
   */
  async function wrappedFetch(input, init) {
    if (disposed) return previous(input, init)
    let url
    try {
      url = new URL(input instanceof Request ? input.url : String(input))
    } catch {
      return previous(input, init)
    }
    const state = origins.get(url.host)
    if (state === undefined) return previous(input, init)

    let request
    try {
      request = new Request(input, init)
    } catch {
      return previous(input, init)
    }
    if (request.signal.aborted) throw request.signal.reason ?? new Error('request aborted')

    totals.requests += 1
    state.requests += 1
    let body
    try {
      body = await materialize(request.body, maxRequestBytes)
    } catch (error) {
      if (error instanceof RequestTooLargeError) {
        return new Response('http3-egress: request body exceeds the configured limit', { status: 413 })
      }
      throw error
    }

    const reserved = body === undefined ? 0 : body.length
    if (reserved > 0) {
      if (maxInflightRequestBytes > 0 && inflightRequestBytes + reserved > maxInflightRequestBytes) {
        return new Response('http3-egress: in-flight request bodies exceed the configured budget', { status: 503 })
      }
      inflightRequestBytes += reserved
    }
    try {
      // Eager mode never makes a request wait for a handshake: the first call
      // after activation (or after a session drop) uses the fallback while a
      // background handshake warms the origin, and later calls ride QUIC.
      if (mode === 'eager' && state.session === undefined) {
        warm(state)
        if (fallback) {
          totals.fallbacks += 1
          state.fallbacks += 1
          return await previous(request.url, {
            method: request.method,
            headers: request.headers,
            body,
            signal: request.signal,
            redirect: request.redirect,
          })
        }
      }

      try {
        const response = await h3Request(state, request, body)
        totals.h3 += 1
        state.h3 += 1
        return response
      } catch (error) {
        state.lastError = errorText(error)
        warm(state)
        if (!fallback) {
          totals.failures += 1
          state.failures += 1
          throw error
        }
        totals.fallbacks += 1
        state.fallbacks += 1
        logger?.warn?.(`http3-egress: ${url.host} did not answer over HTTP/3 (${state.lastError}); using HTTP/1.1`)
        return await previous(request.url, {
          method: request.method,
          headers: request.headers,
          body,
          signal: request.signal,
          redirect: request.redirect,
        })
      }
    } finally {
      if (reserved > 0) inflightRequestBytes -= reserved
    }
  }

  /** Snapshot of routing state for the status endpoint. */
  function status() {
    return {
      installed: true,
      // Another plugin (the session inspector) may wrap fetch above this one;
      // requests still reach this router through that wrapper's original fetch.
      outermost: globalThis.fetch === wrappedFetch,
      mode,
      memory: process.memoryUsage(),
      bufferedRequestBodyBytes: inflightRequestBytes,
      hosts: Object.fromEntries([...origins.entries()].map(([authority, state]) => [authority, {
        requests: state.requests,
        h3: state.h3,
        fallbacks: state.fallbacks,
        failures: state.failures,
        connected: state.session !== undefined,
        warming: state.connecting !== undefined,
        runtime: state.session?.runtimeInfo?.selectedMode ?? null,
        lastError: state.lastError ?? null,
      }])),
      totals,
    }
  }

  /** Restore the previous fetch and close every QUIC session. */
  function uninstall() {
    disposed = true
    if (globalThis.fetch === wrappedFetch) globalThis.fetch = previous
    else logger?.warn?.('http3-egress: global fetch changed after installation; leaving the replacement in place')
    for (const state of origins.values()) {
      const session = state.session
      state.session = undefined
      void session?.close().catch(() => {})
    }
  }

  globalThis.fetch = wrappedFetch
  if (mode === 'eager') for (const state of origins.values()) warm(state)
  return { status, uninstall }
}
