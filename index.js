/**
 * @local/dsh-http3 — an HTTP/3 (QUIC) face for the web GUI.
 *
 * The plugin owns one extra listener built with `@currentspace/http3`:
 * a UDP socket for QUIC/HTTP/3 plus its TLS/TCP fallback for HTTP/2 and
 * HTTP/1.1 (the fallback is what carries `wss://` upgrades, because browsers
 * have no WebSocket over QUIC). Every request is reverse-proxied to the
 * existing `ctx.webServer` origin, so route tables, the `/api` Host/Origin
 * fence, cookie authentication and the WebSocket mux keep working unchanged.
 *
 * @module @local/dsh-http3
 */

import { isIP } from 'node:net'
import z from '@deepseek-ai/schemastery'
import { createNodeServerFactory } from '@currentspace/http3/node'
import { createUpstreamProxy, createUpgradeProxy } from './lib/proxy.js'
import { loadServerTls } from './lib/tls.js'

/** Stable Cordis plugin name. */
export const name = 'http3'

/** The HTTP/3 listener is a face for the composed web server. */
export const inject = ['webServer']

const RUNTIME_MODES = ['auto', 'fast', 'portable', 'wasm']

/** Plugin config. `host`, `port` and `upstream` default from the web server. */
export const Config = z.object({
  host: z.string().description(
    'Local address literal for the QUIC/TLS listener. Defaults to the web server host.',
  ),
  port: z.natural().description(
    'UDP (QUIC) and TCP (TLS fallback) port. Defaults to the web server port + 1; 0 asks the OS for one.',
  ),
  upstream: z.string().description(
    'HTTP(S) origin every request is proxied to. Defaults to the web server origin.',
  ),
  tls: z.object({
    certFile: z.string().required().description('PEM certificate chain, leaf first.'),
    keyFile: z.string().required().description('Unencrypted PEM private key for the leaf certificate.'),
  }).default(undefined).description(
    'TLS material for the HTTP/3 listener. Omit to generate a self-signed certificate under certDir.',
  ),
  certDir: z.string().description(
    'Directory holding the generated key.pem and cert.pem. Defaults to <DSH home>/http3.',
  ),
  runtimeMode: z.union(RUNTIME_MODES.map(mode => z.const(mode))).default('auto').description(
    'quiche binding: auto prefers the native addon and falls back to WASM; the others are explicit.',
  ),
  maxIdleTimeoutMs: z.natural().default(30_000).description(
    'QUIC idle timeout in milliseconds.',
  ),
  upstreamTimeoutMs: z.natural().default(0).description(
    'Upstream socket inactivity timeout in milliseconds; 0 disables it. SSE headers clear it.',
  ),
})

/** Resolved config with every default applied except the web-server-derived ones. */
function resolveAddress(webServer, config) {
  const host = config.host ?? webServer.host
  const port = config.port ?? webServer.port + 1
  if (port > 65_535) {
    throw new Error(`http3: port ${port} is out of range; configure a port below 65536`)
  }
  return { host, port }
}

/** The web server origin local clients reach, or a loopback fallback when it has no URL form. */
function resolveUpstream(webServer) {
  try {
    return webServer.getOrigin()
  } catch {
    const host = webServer.host.includes(':') ? `[${webServer.host}]` : webServer.host
    return `${webServer.protocol}//${host}:${webServer.port}`
  }
}

/** Bracketed URL host for a literal (IPv6 needs brackets). */
function urlHost(host) {
  return isIP(host) === 6 || host.includes(':') ? `[${host}]` : host
}

/**
 * Activate the HTTP/3 face.
 * @param ctx - plugin context carrying the web server service.
 * @param config - validated {@link Config}.
 */
export async function apply(ctx, config) {
  const webServer = ctx.webServer
  const { host, port } = resolveAddress(webServer, config)
  const upstream = config.upstream ?? resolveUpstream(webServer)

  await ctx.effect(async () => {
    const tls = await loadServerTls(config, host)
    const proxy = createUpstreamProxy(upstream, { timeoutMs: config.upstreamTimeoutMs })
    const upgrade = createUpgradeProxy(upstream, { timeoutMs: config.upstreamTimeoutMs })

    const factory = createNodeServerFactory({
      key: tls.key,
      cert: tls.cert,
      // The TLS/TCP fallback serves HTTP/2 and HTTP/1.1 on the same port. The
      // HTTP/1.1 half is what lets `wss://<h3-url>` upgrades reach the mux.
      allowHTTP1: true,
      runtimeMode: config.runtimeMode,
      maxIdleTimeoutMs: config.maxIdleTimeoutMs,
      onRuntimeEvent(info) {
        if (!info.fallbackOccurred) return
        ctx.logger.warn(`http3: ${String(info.selectedMode)} runtime selected through fallback (${String(info.reasonCode ?? 'no reason')})`)
      },
    })

    const server = factory(proxy)
    server.on('upgrade', upgrade)
    server.on('sessionError', error => { ctx.logger.warn(error) })

    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        resolve()
      })
    }).catch(error => {
      proxy.destroy()
      throw error
    })
    server.on('error', error => { ctx.logger.error(error) })

    const actualPort = server.address()?.port ?? port
    const origin = `https://${urlHost(host)}:${actualPort}`
    const source = tls.source === 'generated'
      ? `generated certificate ${tls.certFile}`
      : `certificate ${tls.certFile}`
    ctx.logger.info(`http3: ${origin} serves the web GUI over QUIC/H3 (upstream ${upstream}, ${source})`)
    // DSH binds the browser session to the request authority, so the HTTP/3
    // origin needs its own token exchange; the launch URL is printed by dsh web.
    ctx.logger.info('http3: open the dsh web launch URL on this port once (?token=…) to authenticate the HTTP/3 origin')

    return async () => {
      await new Promise(resolve => { server.close(() => { resolve() }) })
      proxy.destroy()
    }
  }, 'http3: listen')
}
