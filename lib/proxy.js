/**
 * Streaming HTTP(S) upstream bridge for the HTTP/3 listener.
 *
 * The H3 listener is not a router: every request belongs to the origin that
 * already owns the route tables, the Host/Origin fence and the WebSocket mux.
 * So each request is replayed against the web server origin with its Host and
 * Origin headers intact, and the response is streamed back as it arrives
 * (SSE stays open). Upgrades are bridged at the socket level because a
 * WebSocket cannot ride HTTP/3; they arrive on the TLS/TCP fallback instead.
 *
 * @module @local/dsh-http3/lib/proxy
 */

import http from 'node:http'
import https from 'node:https'

/** Hop-by-hop headers that must not cross a proxy hop (RFC 9110 §7.6.1). */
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

/**
 * Header names listed by the `Connection` header are hop-by-hop too.
 * @param headers - incoming request or response headers.
 * @returns the lowercased names to drop, including the fixed set.
 */
function blockedHeaders(headers) {
  const blocked = new Set(HOP_BY_HOP)
  const connection = headers.connection
  const text = Array.isArray(connection) ? connection.join(',') : connection
  if (typeof text === 'string') {
    for (const token of text.split(',')) {
      const name = token.trim().toLowerCase()
      if (name.length > 0) blocked.add(name)
    }
  }
  return blocked
}

/**
 * Copy the end-to-end request headers, keeping `host` and `origin` as the
 * browser wrote them: the web server's trust fence compares those two.
 * @param headers - incoming headers.
 * @returns plain header object safe to replay upstream.
 */
function requestHeaders(headers) {
  const blocked = blockedHeaders(headers)
  const output = {}
  for (const [rawName, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const name = rawName.toLowerCase()
    if (name.startsWith(':')) continue
    if (blocked.has(name)) continue
    output[name] = value
  }
  return output
}

/**
 * Copy the end-to-end response headers. `alt-svc` is dropped because the
 * browser-facing H3 listener advertises itself, and an upstream port there
 * would point browsers at the wrong endpoint.
 * @param headers - upstream response headers.
 * @returns plain header object safe to emit downward.
 */
function responseHeaders(headers) {
  const blocked = blockedHeaders(headers)
  const output = {}
  for (const [rawName, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const name = rawName.toLowerCase()
    if (blocked.has(name) || name === 'alt-svc') continue
    output[name] = value
  }
  return output
}

/**
 * Origin-form request target for the upstream request.
 * @param target - request URL, origin-form from HTTP/3.
 * @returns a path beginning with `/`.
 * @throws when the target is neither origin-form nor an absolute HTTP(S) URL.
 */
function requestTarget(target) {
  const url = target === undefined || target === '' ? '/' : target
  if (url.startsWith('/')) {
    if (url.startsWith('//') || /[\r\n]/u.test(url)) throw new TypeError('invalid request target')
    return url
  }
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError('unsupported request target')
  }
  return `${parsed.pathname}${parsed.search}`
}

/**
 * One raw HTTP/1.1 message head (status line plus headers) for an upgraded
 * socket, whose framing is owned by the tunnel from then on.
 * @param response - upstream response that produced the head.
 * @returns the serialized head.
 */
function rawHead(response) {
  const lines = [`HTTP/1.1 ${String(response.statusCode)} ${response.statusMessage ?? ''}`]
  const headers = response.rawHeaders
  for (let index = 0; index + 1 < headers.length; index += 2) {
    lines.push(`${headers[index]}: ${headers[index + 1]}`)
  }
  return `${lines.join('\r\n')}\r\n\r\n`
}

/**
 * Build the transport, connection options and URL facts for one upstream.
 * @param upstream - absolute http(s) origin.
 * @returns the shared client agent and per-request options.
 */
function upstreamTransport(upstream) {
  const target = new URL(upstream)
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new TypeError('http3: upstream must be an http(s) URL')
  }
  const secure = target.protocol === 'https:'
  const transport = secure ? https : http
  return {
    target,
    secure,
    transport,
    requestOptions: {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port === '' ? undefined : target.port,
      // The hop is local by default and the certificate belongs to the web
      // server; the browser-facing certificate is the one clients verify.
      ...(secure ? { rejectUnauthorized: false } : {}),
    },
  }
}

/**
 * Create a Node-style request handler that streams one request to the origin.
 * @param upstream - absolute http(s) origin.
 * @param options - `timeoutMs` is the socket inactivity timeout, 0 disables it.
 * @returns `(req, res) => void` over the H3 harness request and response.
 */
export function createUpstreamProxy(upstream, options = {}) {
  const { transport, requestOptions } = upstreamTransport(upstream)
  const agent = new transport.Agent({ keepAlive: true, maxSockets: 128 })
  const timeoutMs = options.timeoutMs ?? 0

  /**
   * Release pooled upstream sockets when the listener is disposed.
   * @returns void
   */
  const destroy = () => { agent.destroy() }

  function proxyRequest(req, res) {
    let path
    try {
      path = requestTarget(req.url)
    } catch {
      res.statusCode = 400
      res.end('invalid request target')
      return
    }

    const headers = requestHeaders(req.headers)
    headers['x-forwarded-proto'] = 'https'
    headers['x-forwarded-host'] = req.headers.host ?? ''
    if (req.socket?.remoteAddress !== undefined) headers['x-forwarded-for'] = req.socket.remoteAddress

    let upstreamRequest
    try {
      upstreamRequest = transport.request({
        ...requestOptions,
        method: req.method,
        path,
        headers,
        agent,
      })
    } catch (error) {
      res.statusCode = 502
      res.end('bad gateway')
      return
    }

    // A client drop must cancel the upstream request, and vice versa.
    const abort = () => { upstreamRequest.destroy() }
    req.once('aborted', abort)
    req.once('error', abort)
    res.once('error', abort)
    res.once('close', () => { if (!res.writableFinished) abort() })

    if (timeoutMs > 0) {
      upstreamRequest.setTimeout(timeoutMs, () => {
        upstreamRequest.destroy(new Error('upstream request timed out'))
      })
    }

    upstreamRequest.once('error', () => {
      if (res.destroyed) return
      if (res.headersSent) {
        res.destroy()
        return
      }
      res.statusCode = 502
      res.end('bad gateway')
      req.resume()
    })

    upstreamRequest.once('response', upstreamResponse => {
      // A quiet event stream is healthy; only the connect/header wait is timed.
      const type = upstreamResponse.headers['content-type']
      const mediaType = Array.isArray(type) ? type[0] : type
      if (mediaType?.split(';', 1)[0]?.trim().toLowerCase() === 'text/event-stream') {
        upstreamRequest.setTimeout(0)
      }

      res.statusCode = upstreamResponse.statusCode ?? 502
      if (upstreamResponse.statusMessage !== undefined) res.statusMessage = upstreamResponse.statusMessage
      for (const [name, value] of Object.entries(responseHeaders(upstreamResponse.headers))) {
        res.setHeader(name, value)
      }
      // Emit the head immediately so an idle SSE stream reaches the client.
      res.flushHeaders()
      upstreamResponse.pipe(res)
      upstreamResponse.once('error', error => { res.destroy(error) })
    })

    req.pipe(upstreamRequest)
  }
  proxyRequest.destroy = destroy
  return proxyRequest
}

/**
 * Create a raw-socket upgrade bridge for the TLS/TCP fallback listener.
 * @param upstream - absolute http(s) origin that owns the upgrade route.
 * @param options - reserved for symmetry with {@link createUpstreamProxy}.
 * @returns `(req, socket, head) => void` for the facade's `upgrade` event.
 */
export function createUpgradeProxy(upstream, options = {}) {
  const { transport, requestOptions } = upstreamTransport(upstream)
  void options

  return function proxyUpgrade(req, socket, head) {
    let path
    try {
      path = requestTarget(req.url)
    } catch {
      socket.destroy()
      return
    }

    const headers = requestHeaders(req.headers)
    headers.connection = 'Upgrade'
    headers.upgrade = req.headers.upgrade ?? 'websocket'

    let tunneled = false
    const upstreamRequest = transport.request({
      ...requestOptions,
      method: req.method ?? 'GET',
      path,
      headers,
      // An upgraded connection is owned by the tunnel, never pooled.
      agent: false,
    })

    socket.once('error', () => { if (!tunneled) upstreamRequest.destroy() })
    socket.once('close', () => { upstreamRequest.destroy() })
    upstreamRequest.once('error', () => { if (!tunneled) socket.destroy() })

    upstreamRequest.once('upgrade', (upstreamResponse, upstreamSocket, upstreamHead) => {
      tunneled = true
      upstreamSocket.once('error', () => { socket.destroy() })
      upstreamSocket.once('close', () => { socket.destroy() })
      socket.write(rawHead(upstreamResponse))
      if (upstreamHead.length > 0) socket.write(upstreamHead)
      if (head.length > 0) upstreamSocket.write(head)
      upstreamSocket.pipe(socket)
      socket.pipe(upstreamSocket)
    })

    // A refused upgrade answers with a normal response; relay it and close.
    upstreamRequest.once('response', upstreamResponse => {
      tunneled = true
      socket.write(rawHead(upstreamResponse))
      upstreamResponse.pipe(socket)
      upstreamResponse.once('end', () => { if (!socket.destroyed) socket.end() })
      upstreamResponse.once('error', () => { socket.destroy() })
    })

    upstreamRequest.end()
  }
}
