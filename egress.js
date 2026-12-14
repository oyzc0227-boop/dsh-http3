/**
 * @local/dsh-http3/egress — outbound HTTP/3 routing for model providers.
 *
 * The Host half of this bundle serves browsers over QUIC; this half makes the
 * harness reach providers over QUIC. It wraps `globalThis.fetch`, which is
 * what the pi-ai/openai SDK resolves when it builds a provider client, and
 * routes only the configured origins over HTTP/3. Everything else keeps using
 * the previous fetch, and any origin whose QUIC handshake fails falls back to
 * HTTP/1.1 through that same previous fetch.
 *
 * A small loopback status endpoint exposes counters and a probe so an operator
 * can see whether traffic is really leaving over QUIC.
 *
 * @module @local/dsh-http3/egress
 */

import { createServer } from 'node:http'
import z from '@deepseek-ai/schemastery'
import { installH3Fetch, normalizeOrigins } from './lib/h3-fetch.js'

/** Stable Cordis plugin name. */
export const name = 'http3-egress'

const RUNTIME_MODES = ['auto', 'fast', 'portable', 'wasm']

/** Plugin config. `hosts` lists the provider origins to route over QUIC. */
export const Config = z.object({
  hosts: z.array(z.string()).default([]).description(
    'Provider origins to route over HTTP/3, as host, host:port, or an https:// URL. Only list origins that answer QUIC.',
  ),
  fallback: z.boolean().default(true).description(
    'Use the previous fetch (HTTP/1.1) when the QUIC handshake or request stream fails.',
  ),
  mode: z.union([z.const('eager'), z.const('strict')]).default('eager').description(
    'eager warms QUIC in the background and never delays a request for a handshake; strict tries QUIC first per request.',
  ),
  connectTimeoutMs: z.natural().default(10_000).description(
    'QUIC handshake timeout in milliseconds; slow or long-haul paths may need more.',
  ),
  connectAttempts: z.natural().default(2).description(
    'Handshake attempts per connection before falling back; a flaky QUIC path often accepts the second one.',
  ),
  maxIdleTimeoutMs: z.natural().default(300_000).description(
    'QUIC idle timeout in milliseconds; keep it above the longest expected provider pause.',
  ),
  retryAfterMs: z.natural().default(60_000).description(
    'How long a failed origin stays on the HTTP/1.1 path before QUIC is retried.',
  ),
  maxRequestBytes: z.natural().default(67_108_864).description(
    'Largest request body replayed over QUIC; larger requests are refused with 413.',
  ),
  maxInflightRequestBytes: z.natural().default(134_217_728).description(
    'Budget for request bodies buffered at the same time; more is refused with 503. 0 disables the budget.',
  ),
  runtimeMode: z.union(RUNTIME_MODES.map(mode => z.const(mode))).default('auto').description(
    'quiche binding selection; auto prefers the native addon.',
  ),
  statusPort: z.natural().default(0).description(
    'Loopback HTTP port exposing routing counters and a probe; 0 disables it.',
  ),
  statusHost: z.string().default('127.0.0.1').description(
    'Status listener address.',
  ),
})

/**
 * Serialize one probe result without any credential or body.
 * @param authority - probed origin.
 * @param result - fetch outcome or error.
 * @returns a JSON-safe row.
 */
function probeRow(authority, result) {
  if (result instanceof Error) return { authority, ok: false, error: result.message }
  return { authority, ok: true, status: result.status }
}

/**
 * Start the loopback status endpoint.
 * @param controller - installed H3 fetch handle.
 * @param config - plugin config.
 * @returns the listening server.
 */
async function startStatusServer(controller, config) {
  const server = createServer((request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' })
      response.end()
      return
    }
    const url = new URL(request.url ?? '/', 'http://dsh.invalid')
    if (url.pathname === '/' || url.pathname === '/status') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(`${JSON.stringify(controller.status(), undefined, 2)}\n`)
      return
    }
    if (url.pathname === '/__http3/selftest') {
      void (async () => {
        const hosts = Object.keys(controller.status().hosts)
        const rows = await Promise.all(hosts.map(async authority => {
          try {
            const probe = await globalThis.fetch(`https://${authority}/v1/models`, {
              method: 'GET',
              headers: { accept: 'application/json' },
              signal: AbortSignal.timeout(30_000),
            })
            await probe.body?.cancel().catch(() => {})
            return probeRow(authority, probe)
          } catch (error) {
            return probeRow(authority, error instanceof Error ? error : new Error(String(error)))
          }
        }))
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(`${JSON.stringify({ probe: rows, status: controller.status() }, undefined, 2)}\n`)
      })()
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.statusPort, config.statusHost, () => {
      server.off('error', reject)
      resolve()
    })
  })
  return server
}

/**
 * Activate outbound HTTP/3 routing.
 * @param ctx - plugin context.
 * @param config - validated {@link Config}.
 */
export async function apply(ctx, config) {
  const origins = normalizeOrigins(config.hosts)
  const logger = { warn: message => { ctx.logger.warn(message) } }

  await ctx.effect(async () => {
    const controller = installH3Fetch(config, logger)
    const statusUrl = config.statusPort > 0
      ? `http://${config.statusHost}:${String(config.statusPort)}/`
      : undefined

    let server
    if (config.statusPort > 0) {
      try {
        server = await startStatusServer(controller, config)
      } catch (error) {
        // A stale instance can still hold the port during a reload. Keep the
        // fetch routing installed; the diagnostic endpoint is optional.
        ctx.logger.warn(`http3-egress: status endpoint unavailable (${error instanceof Error ? error.message : String(error)})`)
        server = undefined
      }
    }

    if (origins.length === 0) {
      ctx.logger.warn('http3-egress: no hosts configured; every request keeps using the previous fetch')
    } else {
      ctx.logger.info(`http3-egress: routing ${origins.map(origin => origin.authority).join(', ')} over HTTP/3${statusUrl === undefined ? '' : ` (status ${statusUrl})`}`)
    }

    return async () => {
      if (server !== undefined) {
        await new Promise(resolve => {
          server.close(() => { resolve() })
          // Do not wait on a keep-alive diagnostic client during a reload.
          server.closeAllConnections?.()
        })
      }
      controller.uninstall()
    }
  }, 'http3-egress: fetch')
}
