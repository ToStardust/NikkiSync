import type { IncomingMessage, ServerResponse } from 'node:http'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import type { AssetListResponse, ChangesResponse } from '@nikkisync/protocol'

const encode = promisify(gzip)
const MIN_BYTES = 4096
// Keep the decoded size within SignedHttpClient's limit. Larger pages keep the legacy representation.
const MAX_BYTES = 8 * 1024 * 1024

// Require an explicit gzip offer from v1 clients. An explicit veto wins over a wildcard.
function preferences(header: string | undefined) {
  const weights = new Map<string, number>()
  for (const entry of (header ?? '').toLowerCase().split(',')) {
    const [name, ...params] = entry.trim().split(';').map(part => part.trim())
    if (name !== 'gzip' && name !== 'identity' && name !== '*') continue
    const q = params.length === 0 ? 1 : params.length === 1 && /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(params[0]!)
      ? Number(params[0]!.split('=')[1]) : 0
    weights.set(name, Math.min(weights.get(name) ?? 1, q))
  }
  const identity = weights.get('identity')
  const quality = weights.get('gzip') ?? 0
  return {
    identity: (identity ?? weights.get('*')) !== 0,
    gzip: quality > 0 && quality >= (identity ?? 0)
  }
}

/** Only authenticated list and journal pages pass through this encoder. No shared response cache. */
export class SyncJson {
  private readonly enabled = process.env.NIKKISYNC_SYNC_GZIP !== '0'
  private running = 0

  private compress(bytes: Buffer): Promise<Buffer> {
    return encode(bytes, { level: 1 })
  }

  async send(req: IncomingMessage, res: ServerResponse, read: () => AssetListResponse | ChangesResponse,
             recheck: (revision: number) => 'valid' | 'refresh' | 'denied'): Promise<void> {
    const accept = preferences(req.headers['accept-encoding'])
    const page = read()
    let bytes: Buffer = Buffer.from(JSON.stringify(page))
    let compressed = false
    if (this.enabled && accept.gzip && req.headers.range === undefined && this.running < 2 &&
        bytes.length <= MAX_BYTES && (bytes.length >= MIN_BYTES || !accept.identity)) {
      let encoded: Buffer | undefined
      this.running++
      try { encoded = await this.compress(bytes) }
      catch { /* The original representation is still available, subject to the same access check. */ }
      finally { this.running-- }

      if (res.destroyed || res.writableEnded) return
      const decision = recheck(page.libraryRevision)
      if (decision === 'denied') return
      if (decision === 'refresh') {
        // Re-read and send in the same turn. Never return stale bytes or spin on a busy scanner.
        bytes = Buffer.from(JSON.stringify(read()))
      } else if (encoded && (encoded.length < bytes.length || !accept.identity)) {
        bytes = encoded
        compressed = true
      }
    }

    const headers = { 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' }
    if (!compressed && !accept.identity) {
      res.writeHead(406, { ...headers, 'Content-Length': 0 })
      res.end()
      return
    }
    res.writeHead(200, {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': bytes.length,
      ...(compressed ? { 'Content-Encoding': 'gzip' } : {})
    })
    res.end(bytes)
  }
}
