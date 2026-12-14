# dsh-http3

Adds HTTP/3 (QUIC) to the DeepSeek Harness in both directions, built on
[`@currentspace/http3`](https://www.npmjs.com/package/@currentspace/http3):

- **Inbound (row `http3`).** One extra HTTPS listener serves the web GUI:
  UDP for QUIC/HTTP/3, and a TCP TLS fallback on the same port for HTTP/2 and
  HTTP/1.1 (the fallback carries `wss://` upgrades, because browsers have no
  WebSocket over QUIC). Every request is reverse-proxied to the existing web
  server with `Host` and `Origin` preserved, so route tables, the `/api`
  Host/Origin fence, cookies, SSE and the WebSocket mux keep their owners.
- **Outbound (row `http3-egress`).** A wrapper around `globalThis.fetch` routes
  the listed model-provider origins over HTTP/3. The pi-ai/openai client
  resolves that global fetch for every provider request, so no provider
  `baseURL` changes are needed; only listed origins change transport, and a
  failed QUIC handshake falls back to HTTP/1.1.

## Install on another device

Requirements: a working DSH installation (the plugin targets the 0.3.x plugin
API) and **Node.js 24 or newer**, which is what `@currentspace/http3` requires
on every platform. No build tool is needed.

Install it through the plugin manager as a Git package (`git` and `https://`
specs are accepted):

```text
https://github.com/oyzc0227-boop/dsh-http3
```

or `github:oyzc0227-boop/dsh-http3`. The package installs as
`@local/dsh-http3` together with its dependencies (`@currentspace/http3`,
`@deepseek-ai/schemastery`, `selfsigned`). If the plugin UI only accepts
directories, clone the repository and install its dependencies first:

```bash
gh repo clone oyzc0227-boop/dsh-http3
cd dsh-http3 && npm install
```

then add the absolute path of that directory. A local directory is linked, not
copied, so its dependencies must already live in its own `node_modules`.

After installation, confirm that both rows (`http3` and `http3-egress`) are
active. The inbound listener runs immediately with the defaults described
below. The outbound router ships with `hosts: []`, so it does nothing until the
new device's profile patch names its own HTTP/3-capable provider origins:

```yaml
- id: http3-egress
  name: '@local/dsh-http3/egress'
  config:
    hosts: ['https://api.example.com']
    mode: strict
    statusPort: 3083
```

Restart DSH after editing the profile patch. The generated certificate covers
that device's bind address; authenticate its first page load with the launch
token and the swapped port as shown in [Usage](#usage).

## Usage

The listener defaults to the web server host and to web server port + 1, so a
GUI on `http://127.0.0.1:3080` gains `https://127.0.0.1:3081`.

DSH binds its browser session to the request authority (scheme, host and port),
so the HTTP/3 origin gets its own session. Authenticate it once with the launch
token `dsh web` prints, swapping only the port:

```text
dsh web prints:  http://127.0.0.1:3080/?token=<token>
open over H3:    https://127.0.0.1:3081/?token=<token>
```

That 303 mints the HTTP/3 origin's cookie and the GUI loads over QUIC. Accept
the certificate warning, or trust `cert.pem` first (see below); otherwise the
browser may stay on the TLS/TCP fallback even after authentication.

Without `tls`, one self-signed local certificate is generated under
`<DSH home>/http3/` (`cert.pem`, `key.pem`) and reused until it expires or the
bind address changes. It carries the CA bit and its own SANs, so it is its own
trust anchor: import `cert.pem` once into the browser or system store (or pass
it as `--cacert`) and QUIC verification succeeds. Until then a browser shows a
certificate warning and may stay on HTTP/2. The certificate is never uploaded.

Verify with an HTTP/3 client:

```bash
curl --http3-only -k https://127.0.0.1:3081/
```

## Outbound HTTP/3 for model providers

The `http3-egress` row wraps `globalThis.fetch` and reroutes requests whose
authority is listed in `hosts`. The openai SDK resolves that global fetch when
it builds a provider client (`Shims.getDefaultFetch()` runs per request), so no
provider `baseURL` change is needed. In the default `eager` mode the plugin
warms a QUIC session in the background and the first call or two may use
HTTP/1.1; once the session is up, provider calls ride QUIC.

```yaml
- id: http3-egress
  name: '@local/dsh-http3/egress'
  config:
    hosts:
      - https://api.example.com
    statusPort: 3083
```

The bundle's own patch ships `hosts: []` so no provider origin is committed to
this repository; set the origins you want routed in your profile's
`cordis.patch.yml` (the row below is the override) or directly in the bundle
patch.

Only list origins that actually answer QUIC; a host that does not will pay one
handshake timeout and then stay on the HTTP/1.1 path for `retryAfterMs`. The
status endpoint reports counters and can probe the configured origins:

```bash
curl -s http://127.0.0.1:3083/            # counters, connected sessions
curl -s http://127.0.0.1:3083/__http3/selftest   # 401 from the provider = QUIC works
```

| Field | Default | Meaning |
| --- | --- | --- |
| `hosts` | `[]` | Origins to route over HTTP/3 (`host`, `host:port`, or https URL). |
| `fallback` | `true` | Use the previous fetch (HTTP/1.1) when QUIC fails. |
| `mode` | `eager` | `eager` warms QUIC in the background and never delays a request; `strict` tries QUIC first per request. Use `strict` when the origin's HTTP/1.1 path is unreliable. |
| `connectTimeoutMs` | `10000` | QUIC handshake timeout. |
| `maxIdleTimeoutMs` | `300000` | QUIC idle timeout; keep above long provider pauses. |
| `retryAfterMs` | `60000` | Cooldown before a failed origin retries QUIC. |
| `maxRequestBytes` | `67108864` | Largest request body replayed over QUIC; streams are cut off at the cap. |
| `maxInflightRequestBytes` | `134217728` | Budget for request bodies buffered simultaneously; more is refused with 503. |
| `statusPort` / `statusHost` | `0` / `127.0.0.1` | Loopback counters and probe endpoint. |

Egress limits: it only reaches code paths that call global `fetch` — the
pi-ai/openai provider path does, while DSH's own web fetch (undici) and MCP
transports do not. Request bodies are buffered once (so they can be replayed on
the HTTP/1.1 fallback) up to `maxRequestBytes`. A mid-stream QUIC failure is
surfaced to the caller instead of retried, so a completion is never charged
twice. Streaming responses (SSE) pass through as a web stream; `accept-encoding`
is not forwarded over QUIC so the SDK never sees compressed bytes it cannot
decode.

If another installed plugin wraps `globalThis.fetch` after activation (the
session inspector does), that wrapper captures this one as its original fetch,
so listed origins still pass through the HTTP/3 router and every other request
continues down the chain. This wrapper never re-installs itself over a later
wrapper: two wrappers that each captured the other as "the previous fetch"
would call each other forever. After uninstall, a wrapper that still holds a
reference to this one is passed straight through to the original fetch.

## Memory and diagnostics

- Request bodies are buffered at most once, cut off at `maxRequestBytes` while
  they stream, and capped in aggregate by `maxInflightRequestBytes` (503 above
  it). Response bodies are never buffered by this plugin.
- The router never re-wraps a fetch installed after activation, so it cannot
  form a wrapper cycle with plugins such as the session inspector; later
  wrappers call through to it as their original fetch.
- The status endpoint reports `memory` (`rss`, `heapTotal`, `heapUsed`,
  `external`, `arrayBuffers`) and `bufferedRequestBodyBytes`, which is the
  place to look for growth.

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `host` | web server host | Local address literal for the QUIC/TLS listener. |
| `port` | web server port + 1 | UDP (QUIC) and TCP (TLS fallback) port; `0` asks the OS. |
| `upstream` | web server origin | HTTP(S) origin requests are proxied to. |
| `tls.certFile` / `tls.keyFile` | — | PEM chain (leaf first) and unencrypted key; skip generation. |
| `certDir` | `<DSH home>/http3` | Where the generated `key.pem`, `cert.pem`, `cert.json` live. |
| `runtimeMode` | `auto` | `auto` prefers the native quiche addon and falls back to WASM. |
| `maxIdleTimeoutMs` | `30000` | QUIC idle timeout. |
| `upstreamTimeoutMs` | `0` | Upstream socket inactivity timeout; SSE headers clear it. |

Example row override:

```yaml
- id: http3
  name: '@local/dsh-http3'
  config:
    port: 3443
    tls:
      certFile: /etc/dsh/tls/cert.pem
      keyFile: /etc/dsh/tls/key.pem
```

## Local bundle note

A local-directory install links this bundle to its source directory, so its
npm dependencies live in `<bundle>/node_modules` rather than in the profile;
run `npm install` in the bundle directory after changing `dependencies`. A Git
install lets the package manager resolve those dependencies itself.

## Requirements and limitations

- Node.js 24 or newer, because the quiche binding and its WASM fallback target
  that line.
- The TLS/TCP fallback listens on the configured port, so the HTTP/3 port must
  differ from the web server's TCP port.
- `alt-svc` is advertised by the HTTP/3 listener itself. The existing web
  server responses are not modified, so a browser discovers HTTP/3 by visiting
  the listener origin directly, not by upgrading an existing `http://` tab.
- WebSocket traffic is bridged over the TLS/TCP fallback, not over QUIC. Plain
  `ws://` against the HTTP listener is unaffected.
- The generated certificate covers `localhost`, `127.0.0.1`, `::1` and the
  configured bind address. It is self-signed and its own root; importing it is
  a manual step.
