/**
 * TLS material for the HTTP/3 listener.
 *
 * QUIC requires TLS 1.3 and an `h3` ALPN, so the listener cannot start
 * without a certificate. Operators may point `tls.certFile`/`tls.keyFile` at
 * their own PEM pair; otherwise one self-signed certificate covering the bind
 * address is generated once under `certDir` and reused until it expires or the
 * address changes. The hop to the web server stays plain-or-TLS loopback.
 *
 * @module @local/dsh-http3/lib/tls
 */

import { createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isIP } from 'node:net'
import { join, resolve } from 'node:path'
import selfsigned from 'selfsigned'

/** How long a generated certificate stays valid. */
const GENERATED_DAYS = 3650

/** Bumped when the generated material's shape changes, forcing regeneration. */
const GENERATED_PROFILE = 2

/** Renew a generated certificate when less than this much validity is left. */
const RENEWAL_WINDOW_MS = 24 * 60 * 60 * 1000

/** Default directory for generated material: the DSH home, so it survives a session. */
export function defaultCertDir() {
  const configured = process.env.DSH_HOME
  const home = typeof configured === 'string' && configured.trim() !== ''
    ? resolve(configured)
    : join(homedir(), '.dsh')
  return join(home, 'http3')
}

/**
 * Read one PEM file with a message naming the config field and path.
 * @param field - dotted config field.
 * @param path - absolute file path.
 * @returns the PEM text.
 * @throws when the file is unreadable or empty.
 */
async function readPem(field, path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new Error(`http3: cannot read ${field} ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (text.trim() === '') throw new Error(`http3: ${field} ${path} is empty`)
  return text
}

/**
 * Reject a certificate and key that do not belong together before Node hands
 * a confusing TLS alert to the browser.
 * @param cert - certificate chain PEM.
 * @param key - private key PEM.
 * @param certFile - resolved path for the diagnostic.
 * @param keyFile - resolved path for the diagnostic.
 */
function assertKeyPair(cert, key, certFile, keyFile) {
  let certificate
  try {
    certificate = new X509Certificate(cert)
  } catch (error) {
    throw new Error(`http3: tls.certFile ${certFile} is not a PEM certificate: ${error instanceof Error ? error.message : String(error)}`)
  }
  let privateKey
  try {
    privateKey = createPrivateKey(key)
  } catch (error) {
    throw new Error(`http3: tls.keyFile ${keyFile} is not an unencrypted PEM private key: ${error instanceof Error ? error.message : String(error)}`)
  }
  const fromCertificate = certificate.publicKey.export({ type: 'spki', format: 'der' })
  const fromPrivateKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  if (!fromCertificate.equals(fromPrivateKey)) {
    throw new Error(`http3: tls.certFile ${certFile} and tls.keyFile ${keyFile} are not a matching certificate and key`)
  }
}

/**
 * The names one generated certificate must cover for this bind address.
 * @param host - listener bind address (IP literal or host name).
 * @returns one name per SAN, deduplicated.
 */
function certificateHosts(host) {
  const hosts = new Set([host])
  if (host === 'localhost' || host === '::1' || host.startsWith('127.')) {
    hosts.add('localhost')
    hosts.add('127.0.0.1')
    hosts.add('::1')
  }
  return [...hosts]
}

/**
 * Generate one self-signed certificate covering the requested names.
 * @param hosts - DNS names and IP literals to place in the SAN.
 * @returns PEM key and certificate.
 */
function generateCertificate(hosts) {
  const altNames = hosts.map(value => (isIP(value) === 0
    ? { type: 2, value }
    : { type: 7, ip: value }))
  const pems = selfsigned.generate(
    [{ name: 'commonName', value: hosts[0] }],
    {
      days: GENERATED_DAYS,
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [
        // The certificate is its own trust anchor: operators import this one
        // file, and clients can pass it as `ca`. An end-entity certificate
        // cannot be a trust anchor, so it carries the CA bit instead.
        { name: 'basicConstraints', cA: true },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, keyCertSign: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames },
      ],
    },
  )
  return { cert: pems.cert, key: pems.private }
}

/**
 * Reuse a generated pair only while it is valid and covers this address.
 * @param certFile - certificate path.
 * @param keyFile - key path.
 * @param metaFile - generation metadata path.
 * @param hosts - names the certificate must cover.
 * @returns the reused PEM pair, or undefined when regeneration is required.
 */
async function readReusablePair(certFile, keyFile, metaFile, hosts) {
  try {
    const [cert, key, metaText] = await Promise.all([
      readFile(certFile, 'utf8'),
      readFile(keyFile, 'utf8'),
      readFile(metaFile, 'utf8'),
    ])
    if (cert.trim() === '' || key.trim() === '') return undefined
    const meta = JSON.parse(metaText)
    if (meta.profile !== GENERATED_PROFILE) return undefined
    if (!Array.isArray(meta.hosts) || !hosts.every(host => meta.hosts.includes(host))) return undefined
    const certificate = new X509Certificate(cert)
    if (certificate.validToDate.getTime() - Date.now() <= RENEWAL_WINDOW_MS) return undefined
    return { cert, key }
  } catch {
    return undefined
  }
}

/**
 * Load or create the listener's PEM key and certificate.
 * @param config - plugin config; `tls` and `certDir` are optional.
 * @param host - bind address used to name a generated certificate.
 * @returns the PEM pair, its source, and the certificate path.
 */
export async function loadServerTls(config, host) {
  if (config.tls !== undefined) {
    const certFile = resolve(config.tls.certFile)
    const keyFile = resolve(config.tls.keyFile)
    const [cert, key] = await Promise.all([
      readPem('tls.certFile', certFile),
      readPem('tls.keyFile', keyFile),
    ])
    assertKeyPair(cert, key, certFile, keyFile)
    return { cert, key, source: 'configured', certFile }
  }

  const directory = resolve(config.certDir ?? defaultCertDir())
  const certFile = join(directory, 'cert.pem')
  const keyFile = join(directory, 'key.pem')
  const metaFile = join(directory, 'cert.json')
  const hosts = certificateHosts(host)

  const reused = await readReusablePair(certFile, keyFile, metaFile, hosts)
  if (reused !== undefined) return { ...reused, source: 'generated', certFile }

  const generated = generateCertificate(hosts)
  try {
    await mkdir(directory, { recursive: true })
    await writeFile(keyFile, generated.key, { mode: 0o600 })
    await writeFile(certFile, generated.cert, { mode: 0o644 })
    await writeFile(metaFile, `${JSON.stringify({ profile: GENERATED_PROFILE, hosts, generatedAt: new Date().toISOString() }, undefined, 2)}\n`, { mode: 0o644 })
  } catch (error) {
    throw new Error(`http3: cannot write the generated certificate under ${directory}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { ...generated, source: 'generated', certFile }
}
