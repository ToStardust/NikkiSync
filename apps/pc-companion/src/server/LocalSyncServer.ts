import { createReadStream } from 'node:fs'
import { stat,open } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'
import { X509Certificate,createHash } from 'node:crypto'
import { exportJpeg, MAX_MOTION, rotateMotionVideoForApp } from '../wechat/GalleryRuntime.mjs'
import {
  AssetRepository,
  MetadataDictionaryRepository,
  SyncReadRepository,
  type DatabaseManager
} from '@nikkisync/database'
import {
  API_ROUTES,
  PROTOCOL_VERSION,
  isAssetType,
  type ApiErrorBody,
  type AssetListResponse,
  type ChangesResponse,
  type ClothingSearchResponse,
  type PairRequest,
  type ServerInfoResponse,
  type SuitSearchResponse,
  type WsEvent
} from '@nikkisync/protocol'
import type { MetadataThumbnailCache } from '../metadata/MetadataThumbnailCache.js'
import type { LocalClothingIconPack, PhotoEffectKind } from '../metadata/LocalClothingIconPack.js'
import type { RemoteBridgeService } from '../remote/RemoteBridgeService.js'
import { RemoteRoutes } from '../remote/RemoteRoutes.js'
import { AuthService } from './AuthService.js'
import { SyncJson } from './SyncJson.js'
import { MdnsAdvertiser } from './MdnsAdvertiser.js'
import { PairingError, PairingService } from './PairingService.js'
import { mapAssetDetail, mapAssetSummary, mapChangeRow } from './row-mappers.js'
import { searchClothingLibrary } from './ClothingSearchIndex.js'
import { buildProfileStats } from './ProfileStatsIndex.js'
import { searchSuitLibrary, type SuitSearchAsset } from './SuitSearchIndex.js'
import { WebSocketHub } from './WebSocketHub.js'
import type {DeletionQueue,DeleteIntent} from '../organizer/DeletionQueue.js'
import {AccountSyncSettings} from './AccountSyncSettings.js'
import {InspirationRepository} from '../inspiration/InspirationRepository.js'
import {inspirationRoute} from '../inspiration/InspirationRoutes.js'
import type { SharedLanListener } from './SharedLanListener.js'

export interface LocalSyncServerConfig {
  accountSourceDirectories?:()=>readonly import('../scanner/types.js').ExtraScanRoot[]
  deletions?: DeletionQueue
  name?: string
  host?: string
  port?: number
  tls?: { key: string | Buffer; cert: string | Buffer }
  journalPollMs?: number
  mdns?: boolean
  maxJsonBodyBytes?: number
  metadataThumbnailCache?: MetadataThumbnailCache
  localClothingIcons?: LocalClothingIconPack
  remoteBridge?: RemoteBridgeService
  connectionHosts?: () => string[]
  motionRotationFfmpeg?: string
  sharedLan?: SharedLanListener
}

export interface LocalSyncServerAddress {
  host: string
  port: number
  secure: boolean
}

interface CursorValue { t: string; id: string }

function json(res: ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store'
  })
  res.end(data)
}

function errorBody(code: ApiErrorBody['error']['code'], message: string): ApiErrorBody {
  return { error: { code, message } }
}

async function readVerifiedExportSource(row: Record<string, unknown>, maxBytes: number): Promise<Buffer> {
  const size = Number(row.size_bytes), hash = String(row.sha256)
  if (!Number.isSafeInteger(size) || size < 4 || size > maxBytes || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error('Resource bounds')
  }
  const file = await open(String(row.source_path), 'r')
  let bytes: Buffer | undefined
  try {
    const before = await file.stat()
    if (!before.isFile() || before.size !== size) throw new Error('Source changed')
    bytes = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const part = await file.read(bytes, offset, size - offset, offset)
      if (!part.bytesRead) throw new Error('Source truncated')
      offset += part.bytesRead
    }
    const after = await file.stat()
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino
      || createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error('Source changed')
    return bytes
  } catch (error) {
    bytes?.fill(0)
    throw error
  } finally {
    await file.close()
  }
}

function clothingThumbnailHeaders(mime: string, size: number, sha256: string, fallback = false) {
  return {
    'Content-Type': mime,
    'Content-Length': size,
    'ETag': `"sha256:${sha256}"`,
    'X-NikkiSync-SHA256': sha256,
    'X-NikkiSync-Thumbnail-Source': fallback ? 'fallback' : 'primary',
    'Cache-Control': 'private, max-age=86400'
  }
}

function parseInteger(value: string | null, fallback?: number): number | undefined {
  if (value === null) return fallback
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

function encodeCursor(value: CursorValue): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decodeCursor(value: string | null): CursorValue | undefined {
  if (!value) return undefined
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<CursorValue>
    if (typeof decoded.t === 'string' && typeof decoded.id === 'string') return { t: decoded.t, id: decoded.id }
  } catch { /* invalid cursor */ }
  return undefined
}

class RequestBodyTooLarge extends Error {}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += data.length
    if (total > maxBytes) throw new RequestBodyTooLarge('request body too large')
    chunks.push(data)
  }
  return Buffer.concat(chunks)
}

function pemFingerprint(cert: string | Buffer): string {
  return new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase()
}

function parseRange(value: string | undefined, size: number): { start: number; end: number } | undefined | null {
  if (!value) return undefined
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim())
  if (!match) return null
  const startText = match[1] ?? ''
  const endText = match[2] ?? ''
  if (!startText && !endText) return null
  let start: number
  let end: number
  if (!startText) {
    const suffix = Number(endText)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix); end = size - 1
  } else {
    start = Number(startText)
    end = endText ? Number(endText) : size - 1
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) return null
  return { start, end: Math.min(end, size - 1) }
}

function requestRange(req: IncomingMessage, size: number, etag: string) {
  const range = req.headers.range
  const ifRange = req.headers['if-range']
  return ifRange && ifRange !== etag ? undefined : parseRange(Array.isArray(range) ? range[0] : range, size)
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export class LocalSyncServer {
  readonly inspirations:InspirationRepository
  readonly accounts:AccountSyncSettings
  private readonly deletions:DeletionQueue|undefined
  private exportBusy = false
  private motionExportBusy = false
  private readonly reads: SyncReadRepository
  private readonly assets: AssetRepository
  private readonly dictionary: MetadataDictionaryRepository
  private readonly auth: AuthService
  private readonly syncJson = new SyncJson()
  private readonly pairing: PairingService
  private readonly sockets = new WebSocketHub(() => this.updateJournalPolling())
  private readonly mdns = new MdnsAdvertiser()
  private server: http.Server | https.Server | undefined
  private pollTimer: NodeJS.Timeout | undefined
  private lastBroadcastRevision = 0
  private address: LocalSyncServerAddress | undefined
  private suitSearchSourceCache: { libraryRevision: number; items: SuitSearchAsset[] } | undefined
  private readonly suitSearchResponseCache = new Map<string, SuitSearchResponse>()
  private readonly clothingSearchResponseCache = new Map<string, ClothingSearchResponse>()
  private readonly remoteRoutes: RemoteRoutes | undefined
  private readonly sharedLan: SharedLanListener | undefined
  private readonly config: Required<Pick<LocalSyncServerConfig, 'name' | 'host' | 'port' | 'journalPollMs' | 'mdns' | 'maxJsonBodyBytes'>> & Pick<LocalSyncServerConfig, 'tls' | 'metadataThumbnailCache' | 'localClothingIcons' | 'remoteBridge' | 'connectionHosts' | 'motionRotationFfmpeg'>

  constructor(database: DatabaseManager, config: LocalSyncServerConfig = {}) {
    this.inspirations=new InspirationRepository(database)
    this.deletions=config.deletions
    this.sharedLan = config.sharedLan
    this.accounts=new AccountSyncSettings(database,config.accountSourceDirectories)
    this.reads = new SyncReadRepository(database,()=>this.accounts.selection(),()=>this.accounts.sourceGroups())
    this.assets = new AssetRepository(database)
    this.dictionary = new MetadataDictionaryRepository(database)
    this.auth = new AuthService(database)
    this.pairing = new PairingService(database)
    this.remoteRoutes = config.remoteBridge ? new RemoteRoutes(config.remoteBridge) : undefined
    this.config = {
      name: config.name ?? 'NikkiSync PC',
      host: config.host ?? '0.0.0.0',
      port: config.port ?? 0,
      journalPollMs: config.journalPollMs ?? 250,
      mdns: config.mdns ?? true,
      maxJsonBodyBytes: config.maxJsonBodyBytes ?? 1024 * 1024,
      ...(config.connectionHosts ? { connectionHosts: config.connectionHosts } : {}),
      ...(config.motionRotationFfmpeg ? { motionRotationFfmpeg: config.motionRotationFfmpeg } : {}),
      ...(config.tls ? { tls: config.tls } : {}),
      ...(config.metadataThumbnailCache ? { metadataThumbnailCache: config.metadataThumbnailCache } : {}),
      ...(config.localClothingIcons ? { localClothingIcons: config.localClothingIcons } : {}),
      ...(config.remoteBridge ? { remoteBridge: config.remoteBridge } : {})
    }
  }

  get serverId(): string { return this.pairing.identity.serverId }

  async start(): Promise<LocalSyncServerAddress> {
    if (this.server) return this.address!
    if (this.remoteRoutes && !this.config.tls) throw new Error('TLS is required for Remote Bridge routes')
    if (this.sharedLan && !this.config.tls) throw new Error('TLS is required for a shared LAN listener')
    const server = this.config.tls
      ? https.createServer(this.config.tls, (req, res) => { void this.handle(req, res) })
      : http.createServer((req, res) => { void this.handle(req, res) })
    this.server = server
    server.on('upgrade', (req, socket) => this.handleUpgrade(req, socket))
    try {
      const sharedPort = await this.sharedLan?.start(this.config.host, this.config.port)
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(this.sharedLan ? 0 : this.config.port, this.sharedLan ? '127.0.0.1' : this.config.host, () => resolve())
      })
      const value = server.address()
      if (!value || typeof value === 'string') throw new Error('Local sync server did not expose a TCP address')
      this.sharedLan?.attachApp(value.port)
      const port = sharedPort ?? value.port
      this.address = { host: this.config.host, port, secure: Boolean(this.config.tls) }
      this.lastBroadcastRevision = this.reads.currentRevision()
      if (this.config.mdns) this.mdns.start({ serverId: this.serverId, name: this.config.name, port })
      return this.address
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  async stop(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = undefined
    this.mdns.stop(); this.sockets.close()
    this.config.remoteBridge?.closeAllSessions()
    const server = this.server
    this.server = undefined; this.address = undefined
    await this.sharedLan?.stop()
    if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  createPairingPayload(host: string, ttlMs?: number) {
    if (!this.address) throw new Error('Server must be started before creating a pairing payload')
    if (!this.config.tls) throw new Error('TLS is required for production pairing payloads')
    return this.pairing.createQrPayload({
      host,
      port: this.address.port,
      tlsFingerprintSha256: pemFingerprint(this.config.tls.cert),
      ...(ttlMs === undefined ? {} : { ttlMs })
    })
  }

  createRemoteSession(host: string, resourceIds: readonly string[]) {
    if (!this.address || !this.config.tls || !this.config.remoteBridge) throw new Error('Remote Bridge is not running')
    return this.config.remoteBridge.createSession(resourceIds, {
      endpoint: `https://${host}:${this.address.port}`,
      tlsFingerprintSha256: pemFingerprint(this.config.tls.cert)
    })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://nikkisync.local')
      if(url.pathname==='/v1/inspiration'||url.pathname.startsWith('/v1/inspiration/')){
        await inspirationRoute(req,res,url,'/v1/inspiration',this.inspirations,body=>Boolean(this.auth.verifyRequest(req,body)));return
      }
      if(req.method==='POST'&&url.pathname==='/v1/organizer/sync'){
        // 500 current Android intents fit under 128 KiB until the desktop adds
        // their whole-batch challenge. Keep that signed confirmation atomic and
        // allow bounded headroom for fingerprints, challenges and result receipts.
        const body=await readBody(req,256*1024)
        const device=this.auth.verifyRequest(req,body)
        if(!device)return json(res,401,errorBody('unauthorized','Request signature is missing or invalid'))
        if(!this.deletions)return json(res,404,errorBody('not_found','Organizer requires a newer desktop'))
        try {const value=JSON.parse(body.toString('utf8')) as {items:DeleteIntent[]};return json(res,200,{items:await this.deletions.sync(device,value.items)})}
        catch{return json(res,400,errorBody('bad_request','Invalid organizer request'))}
      }
      if (this.remoteRoutes && url.pathname.startsWith('/remote/')) {
        await this.remoteRoutes.handle(req, res)
        return
      }
      if (req.method === 'GET' && url.pathname === API_ROUTES.serverInfo) return this.serverInfo(res)
      if (req.method === 'POST' && url.pathname === API_ROUTES.pair) return void await this.handlePair(req, res)
      const metadataMatch = /^\/v1\/assets\/([^/]+)\/metadata$/.exec(url.pathname)
      if (req.method === 'PATCH' && metadataMatch) {
        const body = await readBody(req, this.config.maxJsonBodyBytes)
        if (!this.auth.verifyRequest(req, body)) return json(res, 401, errorBody('unauthorized', 'Request signature is missing or invalid'))
        return this.updateMetadata(body, res, decodeURIComponent(metadataMatch[1]!))
      }
      const device = this.auth.verifyDevice(req)
      if (!device) return json(res, 401, errorBody('unauthorized', 'Request signature is missing or invalid'))
      if (req.method === 'GET' && (url.pathname === API_ROUTES.assets || url.pathname === API_ROUTES.changes)) {
        const send = (read: () => AssetListResponse | ChangesResponse) =>
          this.syncJson.send(req, res, read, revision => {
            if (!device.stillPaired()) {
              json(res, 401, errorBody('unauthorized', 'Device is no longer paired'))
              return 'denied'
            }
            // Resolving source directories can itself advance the sharing revision.
            if (this.accounts.selection() !== undefined) this.accounts.sourceGroups()
            return revision === this.reads.currentRevision() ? 'valid' : 'refresh'
          })
        if (url.pathname === API_ROUTES.assets) return void await this.listAssets(url, res, send)
        return void await this.listChanges(url, res, send)
      }
      if (req.method === 'GET' && url.pathname === API_ROUTES.suitSearch) return this.searchSuits(url, res)
      if (req.method === 'GET' && url.pathname === API_ROUTES.clothingSearch) return this.searchClothing(url, res)
      if (req.method === 'GET' && url.pathname === API_ROUTES.profileStats) return this.profileStats(res)
      const clothingThumbnailMatch = /^\/v1\/assets\/([^/]+)\/clothing\/([^/]+)\/thumbnail$/.exec(url.pathname)
      if ((req.method === 'GET' || req.method === 'HEAD') && clothingThumbnailMatch) {
        return void await this.streamClothingThumbnail(
          req,
          res,
          decodeURIComponent(clothingThumbnailMatch[1]!),
          decodeURIComponent(clothingThumbnailMatch[2]!)
        )
      }
      const effectThumbnail = /^\/v1\/assets\/([^/]+)\/effects\/(pose|lighting|filter)\/([^/]+)\/thumbnail$/.exec(url.pathname)
      if ((req.method === 'GET' || req.method === 'HEAD') && effectThumbnail) {
        return void await this.streamEffectThumbnail(req, res, decodeURIComponent(effectThumbnail[1]!),
          effectThumbnail[2] as PhotoEffectKind, decodeURIComponent(effectThumbnail[3]!))
      }
      const assetMatch = /^\/v1\/assets\/([^/]+)$/.exec(url.pathname)
      if (req.method === 'GET' && assetMatch) return this.assetDetail(decodeURIComponent(assetMatch[1]!), res)
      const resourceMatch = /^\/v1\/assets\/([^/]+)\/resources\/([^/]+)$/.exec(url.pathname)
      const exportMatch = /^\/v1\/assets\/([^/]+)\/resources\/([^/]+)\/export$/.exec(url.pathname)
      if((req.method==='GET'||req.method==='HEAD')&&exportMatch)return void await this.exportStill(req,res,url,decodeURIComponent(exportMatch[1]!),decodeURIComponent(exportMatch[2]!))
      const motionExportMatch = /^\/v1\/assets\/([^/]+)\/resources\/([^/]+)\/rotate-video$/.exec(url.pathname)
      if (req.method === 'GET' && motionExportMatch) {
        return void await this.exportRotatedVideo(req, res, url,
          decodeURIComponent(motionExportMatch[1]!), decodeURIComponent(motionExportMatch[2]!))
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && resourceMatch) {
        return void await this.streamResource(req, res, decodeURIComponent(resourceMatch[1]!), decodeURIComponent(resourceMatch[2]!))
      }
      json(res, 404, errorBody('not_found', 'Route not found'))
    } catch (error) {
      if(error instanceof RequestBodyTooLarge)return json(res,413,errorBody('bad_request','Request body too large'))
      json(res, 500, errorBody('internal_error', error instanceof Error ? error.message : 'Internal server error'))
    }
  }

  private serverInfo(res: ServerResponse): void {
    const body: ServerInfoResponse = {
      protocolVersion: PROTOCOL_VERSION,
      serverId: this.serverId,
      name: this.config.name,
      libraryRevision: this.reads.currentRevision(),
      capabilities: { websocketEvents: true, rangeRequests: true, metadataV1: true, motionAssets: true, suitSearch: true, clothingSearch: true, profileStats: true, inspirationV1: true }
    }
    json(res, 200, { ...body, ...(this.config.connectionHosts ? { connectionHosts: this.config.connectionHosts().slice(0, 8) } : {}) })
  }

  private async handlePair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, this.config.maxJsonBodyBytes)
    let parsed: PairRequest
    try { parsed = JSON.parse(body.toString('utf8')) as PairRequest }
    catch { return json(res, 400, errorBody('bad_request', 'Pair request must be valid JSON')) }
    if (!parsed?.pairingToken || !parsed.device?.deviceId || !parsed.device?.publicKey) {
      return json(res, 400, errorBody('bad_request', 'Pair request is missing required fields'))
    }
    try { json(res, 200, this.pairing.pair(parsed, this.config.name)) }
    catch (error) {
      if (error instanceof PairingError) return json(res, error.code === 'pairing_expired' ? 410 : 401, errorBody(error.code, error.message))
      throw error
    }
  }

  private async listAssets(url: URL, res: ServerResponse, send: (read: () => AssetListResponse) => Promise<void>): Promise<void> {
    const rawLimit = parseInteger(url.searchParams.get('limit'), 100)
    if (rawLimit === undefined || rawLimit < 1 || rawLimit > 500) return json(res, 400, errorBody('bad_request', 'limit must be 1..500'))
    const cursorParam = url.searchParams.get('cursor')
    const cursor = decodeCursor(cursorParam)
    if (cursorParam && !cursor) return json(res, 400, errorBody('bad_request', 'cursor is invalid'))
    const assetType = url.searchParams.get('type')
    if (assetType && !isAssetType(assetType)) return json(res, 400, errorBody('bad_request', 'type is invalid'))
    const afterRevisionParam = url.searchParams.get('afterRevision')
    const afterRevision = parseInteger(afterRevisionParam)
    if (afterRevisionParam !== null && afterRevision === undefined) return json(res, 400, errorBody('bad_request', 'afterRevision is invalid'))
    const includeDeleted = url.searchParams.get('includeDeleted') === 'true'
    return send(() => {
      const rows = this.reads.listAssets({
        limit: rawLimit + 1,
        ...(cursor ? { cursorTime: cursor.t, cursorAssetId: cursor.id } : {}),
        ...(assetType ? { assetType } : {}),
        ...(afterRevision === undefined ? {} : { afterRevision }),
        includeDeleted
      })
      const hasMore = rows.length > rawLimit
      const pageRows = rows.slice(0, rawLimit)
      const resources = this.reads.listResourcesForAssets(pageRows.map(row => String(row.asset_id)))
      const items = pageRows.map(row => mapAssetSummary(row, resources.get(String(row.asset_id)) ?? []))
      const last = pageRows.at(-1)
      const nextCursor = hasMore && last
        ? encodeCursor({ t: String(last.captured_at ?? last.discovered_at), id: String(last.asset_id) })
        : undefined
      return {
        items,
        ...(nextCursor ? { nextCursor } : {}),
        libraryRevision: this.reads.currentRevision()
      }
    })
  }

  private suitSearchSource(libraryRevision: number): SuitSearchAsset[] {
    if (this.suitSearchSourceCache?.libraryRevision === libraryRevision) {
      return this.suitSearchSourceCache.items
    }

    const resourcesByAsset = new Map<string, Record<string, unknown>[]>()
    for (const resource of this.reads.listSuitSearchResources()) {
      const assetId = String(resource.asset_id)
      const resources = resourcesByAsset.get(assetId) ?? []
      resources.push(resource)
      resourcesByAsset.set(assetId, resources)
    }

    const items = this.reads.listSuitSearchAssets().map((row) => {
      const assetId = String(row.asset_id)
      return {
        asset: mapAssetSummary(row, resourcesByAsset.get(assetId) ?? []),
        metadataJson: String(row.metadata_json)
      }
    })

    this.suitSearchSourceCache = { libraryRevision, items }
    this.suitSearchResponseCache.clear()
    this.clothingSearchResponseCache.clear()
    return items
  }

  private searchSuits(url: URL, res: ServerResponse): void {
    const query = (url.searchParams.get('q') ?? '').trim()
    if (!query) return json(res, 400, errorBody('bad_request', 'q is required'))
    if (query.length > 80) return json(res, 400, errorBody('bad_request', 'q is too long'))

    const libraryRevision = this.reads.currentRevision()
    const manifest = this.dictionary.getActiveManifest()
    const dictionaryKey = manifest
      ? [manifest.provider, manifest.providerVersion, manifest.fetchedAt ?? manifest.generatedAt ?? ''].join(':')
      : 'none'
    const cacheKey = [libraryRevision, dictionaryKey, query.toLocaleLowerCase()].join('\u0000')
    const cached = this.suitSearchResponseCache.get(cacheKey)
    if (cached) return json(res, 200, cached)

    const response = searchSuitLibrary(this.suitSearchSource(libraryRevision), manifest, query)
    this.suitSearchResponseCache.set(cacheKey, response)
    if (this.suitSearchResponseCache.size > 32) {
      const oldestKey = this.suitSearchResponseCache.keys().next().value
      if (oldestKey !== undefined) this.suitSearchResponseCache.delete(oldestKey)
    }
    json(res, 200, response)
  }

  private searchClothing(url: URL, res: ServerResponse): void {
    const query = (url.searchParams.get('q') ?? '').trim()
    if (!query) return json(res, 400, errorBody('bad_request', 'q is required'))
    if (query.length > 80) return json(res, 400, errorBody('bad_request', 'q is too long'))

    const libraryRevision = this.reads.currentRevision()
    const manifest = this.dictionary.getActiveManifest()
    const dictionaryKey = manifest
      ? [manifest.provider, manifest.providerVersion, manifest.fetchedAt ?? manifest.generatedAt ?? ''].join(':')
      : 'none'
    const cacheKey = [libraryRevision, dictionaryKey, query.toLocaleLowerCase()].join('\u0000')
    const cached = this.clothingSearchResponseCache.get(cacheKey)
    if (cached) return json(res, 200, cached)

    const response = searchClothingLibrary(this.suitSearchSource(libraryRevision), manifest, query)
    this.clothingSearchResponseCache.set(cacheKey, response)
    if (this.clothingSearchResponseCache.size > 32) {
      const oldestKey = this.clothingSearchResponseCache.keys().next().value
      if (oldestKey !== undefined) this.clothingSearchResponseCache.delete(oldestKey)
    }
    json(res, 200, response)
  }

  private profileStats(res: ServerResponse): void {
    const libraryRevision = this.reads.currentRevision()
    const body = buildProfileStats(
      this.suitSearchSource(libraryRevision),
      this.dictionary.getActiveManifest(),
      libraryRevision
    )
    json(res, 200, body)
  }

  private assetDetail(assetId: string, res: ServerResponse): void {
    const row = this.reads.getAsset(assetId)
    if (!row) return json(res, 404, errorBody('not_found', 'Asset not found'))
    json(res, 200, mapAssetDetail(row, this.reads.listResources(assetId), !!this.config.localClothingIcons))
  }

  private updateMetadata(body: Buffer, res: ServerResponse, assetId: string): void {
    if (!this.reads.getAsset(assetId)) return json(res, 404, errorBody('not_found', 'Asset not found'))
    let parsed: unknown
    try { parsed = JSON.parse(body.toString('utf8')) }
    catch { return json(res, 400, errorBody('bad_request', 'Metadata patch must be valid JSON')) }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return json(res, 400, errorBody('bad_request', 'Metadata patch must be a JSON object'))
    }
    const allowed = new Set(['capture', 'camera', 'filter', 'lighting', 'photography', 'nikki', 'dressing', 'interactions', 'location'])
    const patch: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!allowed.has(key)) return json(res, 400, errorBody('bad_request', `Metadata field is read-only or unsupported: ${key}`))
      patch[key] = value
    }
    const revision = this.assets.updateMetadata(assetId, patch)
    const row = this.reads.getAsset(assetId)!
    json(res, 200, { ...mapAssetDetail(row, this.reads.listResources(assetId), !!this.config.localClothingIcons), revision })
  }

  private async listChanges(url: URL, res: ServerResponse, send: (read: () => ChangesResponse) => Promise<void>): Promise<void> {
    const after = parseInteger(url.searchParams.get('after'))
    if (after === undefined) return json(res, 400, errorBody('bad_request', 'after revision is required'))
    return send(() => {
      const {rows, current, fullResyncRequired} = this.reads.listChangesAfter(after, () => this.accounts.revision())
      return { changes: rows.map(mapChangeRow), libraryRevision: current, fullResyncRequired }
    })
  }

  private clothingThumbnailSource(assetId: string, clothingId: string): { sourceUrls: string[]; versionKey: string } | undefined {
    const row = this.reads.getAsset(assetId)
    if (!row?.metadata_json || row.asset_state === 'deleted') return undefined
    try {
      const metadata = objectOf(JSON.parse(String(row.metadata_json)))
      const dressing = objectOf(metadata?.dressing)
      const clothes = Array.isArray(dressing?.clothes) ? dressing.clothes : []
      const local = this.config.localClothingIcons
      const clothing = clothes.find((item: unknown) => {
        const id = objectOf(item)?.id ?? (local ? item : undefined)
        return (typeof id === 'string' || typeof id === 'number') && String(id) === clothingId
      })
      if (!clothing) return undefined
      if (local) return { sourceUrls: [], versionKey: '' }
      const item = objectOf(clothing)!

      const sourceUrls: string[] = []
      const addSource = (value: unknown) => {
        if (typeof value !== 'string' || !/^https:\/\//i.test(value) || sourceUrls.includes(value)) return
        sourceUrls.push(value)
      }
      addSource(item.thumbnail)
      if (Array.isArray(item.thumbnailFallbacks)) {
        for (const fallback of item.thumbnailFallbacks) addSource(fallback)
      }
      if (sourceUrls.length === 0) return undefined

      const dictionary = objectOf(objectOf(metadata?.raw)?.dictionary)
      const versionKey = typeof dictionary?.providerVersion === 'string' ? dictionary.providerVersion : ''
      return { sourceUrls, versionKey }
    } catch {
      return undefined
    }
  }

  private async streamClothingThumbnail(req: IncomingMessage, res: ServerResponse, assetId: string, clothingId: string): Promise<void> {
    const source = this.clothingThumbnailSource(assetId, clothingId)
    if (!source) return json(res, 404, errorBody('resource_not_ready', 'Clothing thumbnail is unavailable'))
    const local = this.config.localClothingIcons
    if (local) {
      const thumbnail = await local.read(clothingId)
      if (!thumbnail) return json(res, 404, errorBody('resource_not_ready', 'Clothing thumbnail is unavailable'))
      res.writeHead(200, clothingThumbnailHeaders(thumbnail.mime, thumbnail.image.length, thumbnail.sha256, thumbnail.source === 'category'))
      res.end(req.method === 'HEAD' ? undefined : thumbnail.image)
      return
    }
    const cache = this.config.metadataThumbnailCache
    if (!cache) return json(res, 404, errorBody('resource_not_ready', 'Clothing thumbnail is unavailable'))

    let thumbnail
    let sourceIndex = -1
    const failures: string[] = []
    for (let index = 0; index < source.sourceUrls.length; index++) {
      try {
        thumbnail = await cache.get(source.sourceUrls[index]!, source.versionKey)
        sourceIndex = index
        break
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error))
      }
    }
    if (!thumbnail) {
      console.warn(`[NikkiSync] clothing thumbnail unavailable for ${clothingId}: ${failures.join(' | ')}`)
      return json(res, 503, errorBody('resource_not_ready', 'Clothing thumbnail sources are temporarily unavailable'))
    }
    res.writeHead(200, clothingThumbnailHeaders(thumbnail.mimeType, thumbnail.sizeBytes, thumbnail.sha256, sourceIndex !== 0))
    if (req.method === 'HEAD') return void res.end()
    createReadStream(thumbnail.path).pipe(res)
  }

  private async streamEffectThumbnail(req: IncomingMessage, res: ServerResponse, assetId: string,
    kind: PhotoEffectKind, id: string): Promise<void> {
    const asset = this.reads.getAsset(assetId)
    let matching = false
    if (asset?.metadata_json && asset.asset_state !== 'deleted') {
      try {
        const metadata = objectOf(JSON.parse(String(asset.metadata_json)))
        const entries = kind === 'pose' ? [metadata?.pose, metadata?.action] : [metadata?.[kind]]
        matching = entries.some(entry => {
          const value = objectOf(entry)?.id
          return (typeof value === 'string' || typeof value === 'number') && String(value) === id
        })
      } catch { /* Invalid photo metadata cannot authorize a thumbnail. */ }
    }
    const thumbnail = matching ? await this.config.localClothingIcons?.readEffect(kind, id) : undefined
    if (!thumbnail) return json(res, 404, errorBody('resource_not_ready', 'Photo effect thumbnail is unavailable'))
    res.writeHead(200, clothingThumbnailHeaders(thumbnail.mime, thumbnail.image.length, thumbnail.sha256))
    res.end(req.method === 'HEAD' ? undefined : thumbnail.image)
  }

  private async streamResource(req: IncomingMessage, res: ServerResponse, assetId: string, resourceId: string): Promise<void> {
    const row = this.reads.getResource(assetId, resourceId)
    if (!row || String(row.stable_state) !== 'stable') return json(res, 404, errorBody('resource_not_ready', 'Resource not found or not ready'))
    const sourcePath = String(row.source_path)
    let info
    try { info = await stat(sourcePath) }
    catch { return json(res, 404, errorBody('resource_not_ready', 'Source file is unavailable')) }
    if (res.destroyed) return
    const size = info.size
    // Playback requests only ranges, so it cannot hash the complete file on
    // every seek. Refuse a video whose indexed size or modification time changed.
    if(String(row.mime_type)==='video/mp4'&&(size!==Number(row.size_bytes)||
      (row.modified_at&&Math.trunc(info.mtimeMs)!==Date.parse(String(row.modified_at)))))
      return json(res,409,errorBody('resource_not_ready','Video changed; rescan before playback'))
    const etag = `"sha256:${String(row.sha256)}"`
    const range = requestRange(req, size, etag)
    if (range === null) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' }); res.end(); return
    }
    const headers: Record<string, string | number> = {
      'Content-Type': String(row.mime_type),
      'Accept-Ranges': 'bytes',
      'ETag': etag,
      'X-NikkiSync-SHA256': String(row.sha256),
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(String(row.file_name))}`
    }
    if (range) {
      headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`
      headers['Content-Length'] = range.end - range.start + 1
    } else {
      headers['Content-Length'] = size
    }
    res.writeHead(range ? 206 : 200, headers)
    if (req.method === 'HEAD') return void res.end()
    const stream = createReadStream(sourcePath, range ?? undefined)
    res.once('close', () => stream.destroy())
    stream.once('error', () => res.destroy())
    stream.pipe(res)
  }

  private async exportStill(req:IncomingMessage,res:ServerResponse,url:URL,assetId:string,resourceId:string):Promise<void>{
    const exif=url.searchParams.get('exif'),rotation=Number(url.searchParams.get('rotation'))
    const cameraName=url.searchParams.get('cameraName')??undefined
    if(Array.from(url.searchParams.keys()).some(x=>!['exif','rotation','cameraName'].includes(x))||url.searchParams.getAll('exif').length!==1||url.searchParams.getAll('rotation').length!==1||url.searchParams.getAll('cameraName').length>1||cameraName!==undefined&&(exif!=='true'||!cameraName.trim()||cameraName!==cameraName.trim()||Buffer.byteLength(cameraName,'utf8')>256||/[\u0000-\u001f\u007f-\u009f]/u.test(cameraName))||!['true','false'].includes(exif??'')||!['0','90','180','270'].includes(url.searchParams.get('rotation')??''))return json(res,400,errorBody('bad_request','Invalid JPEG export options'))
    const row=this.reads.getResource(assetId,resourceId),asset=this.reads.getAsset(assetId)
    if(!row||!asset||asset.asset_type!=='photo'||asset.asset_state!=='ready'||row.stable_state!=='stable'||!['source_primary','source_high_quality'].includes(String(row.role))||row.mime_type!=='image/jpeg')return json(res,404,errorBody('resource_not_ready','Ordinary JPEG resource unavailable'))
    if(this.exportBusy)return json(res,429,errorBody('resource_not_ready','Please retry after the current export'))
    this.exportBusy=true;let bytes:Buffer|undefined,output:Buffer|undefined
    try{
      const maxExportSize=128*1024*1024
      bytes=await readVerifiedExportSource(row,maxExportSize)
      let metadata:any;try{metadata=JSON.parse(String(asset.metadata_json??'{}'))}catch{}
      metadata={...(metadata&&typeof metadata==='object'?metadata:{}),
        capture:{...(metadata?.capture??{}),capturedAt:metadata?.capture?.capturedAt??asset.captured_at}};
      output=exportJpeg(bytes,metadata,{exif:exif==='true',rotation,cameraName},maxExportSize);const exportedHash=createHash('sha256').update(output).digest('hex')
      if (res.destroyed) return
      const etag = `"sha256:${exportedHash}"`
      const range = requestRange(req, output.length, etag)
      if (range === null) {
        res.writeHead(416, { 'Content-Range': `bytes */${output.length}`, 'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, no-store', ETag: etag })
        res.end()
        return
      }
      const body = range ? output.subarray(range.start, range.end + 1) : output
      res.writeHead(range ? 206 : 200, {
        'Content-Type': 'image/jpeg', 'Content-Length': body.length, 'Accept-Ranges': 'bytes', ETag: etag,
        'X-NikkiSync-SHA256': exportedHash, 'X-NikkiSync-Exif': exif === 'true' ? '1' : '0',
        'X-NikkiSync-Rotation': String(rotation), 'X-NikkiSync-Export': 'jpeg-exif-v1', 'Cache-Control': 'private, no-store',
        ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${output.length}` } : {})
      })
      if(req.method==='HEAD'){res.end();return}
      await new Promise<void>(resolve=>{res.once('close',resolve);res.end(body,resolve)})
    }catch{if(!res.destroyed&&!res.headersSent)json(res,409,errorBody('resource_not_ready','Source changed or JPEG metadata cannot be safely exported'));else if(!res.destroyed)res.destroy()}
    finally{bytes?.fill(0);output?.fill(0);this.exportBusy=false}
  }

  private async exportRotatedVideo(req: IncomingMessage, res: ServerResponse, url: URL,
    assetId: string, resourceId: string): Promise<void> {
    const ffmpeg = this.config.motionRotationFfmpeg
    if (!this.config.tls || !ffmpeg) return json(res, 404, errorBody('not_found', 'Video rotation is unavailable'))

    const query = url.searchParams
    const rotation = query.get('rotation') ?? ''
    const hash = query.get('sha256') ?? ''
    const coverId = query.get('coverId')
    const coverHash = query.get('coverSha256')
    const wantsCover = coverId !== null || coverHash !== null
    if (req.headers.range || !['90','180','270'].includes(rotation) || !/^[a-f0-9]{64}$/.test(hash)
      || query.size !== (wantsCover ? 4 : 2)
      || (wantsCover && (!coverId || !coverHash || !/^[a-f0-9]{64}$/.test(coverHash)))) {
      return json(res, 400, errorBody('bad_request', 'Invalid video rotation options'))
    }

    const asset = this.reads.getAsset(assetId)
    const row = this.reads.getResource(assetId, resourceId)
    if (!asset || !row || !['motion_photo','video'].includes(String(asset.asset_type)) || asset.asset_state !== 'ready'
      || row.stable_state !== 'stable' || row.role !== 'source_motion' || row.mime_type !== 'video/mp4') {
      return json(res, 404, errorBody('resource_not_ready', 'Video resource unavailable'))
    }
    const coverRow = coverId === null ? undefined : this.reads.getResource(assetId, coverId)
    if (wantsCover && (!coverRow || asset.asset_type !== 'motion_photo' || coverRow.stable_state !== 'stable'
      || !['source_high_quality','source_primary'].includes(String(coverRow.role)) || coverRow.mime_type !== 'image/jpeg')) {
      return json(res, 404, errorBody('resource_not_ready', 'Live cover unavailable'))
    }
    if (row.sha256 !== hash || (coverRow && coverRow.sha256 !== coverHash)) {
      return json(res, 409, errorBody('resource_not_ready', 'Source version changed'))
    }
    if (this.motionExportBusy) return json(res, 429, errorBody('resource_not_ready', 'A video export is already running'))

    this.motionExportBusy = true
    let source: Buffer | undefined, cover: Buffer | undefined, output: Buffer | undefined
    try {
      try {
        source = await readVerifiedExportSource(row, MAX_MOTION)
        if (coverRow) cover = await readVerifiedExportSource(coverRow, MAX_MOTION)
      } catch {
        if (!res.destroyed) json(res, 409, errorBody('resource_not_ready', 'Source changed or exceeds the rotation limit'))
        return
      }
      if (res.destroyed) return
      const result = await rotateMotionVideoForApp(source, Number(rotation), ffmpeg, cover)
      output = result.video
      if (res.destroyed) return
      const current = this.reads.getResource(assetId, resourceId)
      if (current?.sha256 !== hash || current.stable_state !== 'stable'
        || this.reads.getAsset(assetId)?.asset_state !== 'ready'
        || (coverId && this.reads.getResource(assetId, coverId)?.sha256 !== coverHash)) {
        return json(res, 409, errorBody('resource_not_ready', 'Source or sharing selection changed'))
      }
      res.writeHead(200, {
        'Content-Type': 'video/mp4', 'Content-Length': output.length, 'Cache-Control': 'private, no-store',
        'X-NikkiSync-SHA256': createHash('sha256').update(output).digest('hex'),
        'X-NikkiSync-Source-SHA256': hash, 'X-NikkiSync-Rotation': rotation, 'X-NikkiSync-Export': 'video-rotate-v1',
        ...(result.coverFrameIndex !== undefined ? { 'X-NikkiSync-Cover-Frame': result.coverFrameIndex } : {})
      })
      await new Promise<void>(resolve => { res.once('close', resolve); res.end(output, resolve) })
    } catch {
      if (!res.destroyed && !res.headersSent) json(res, 422, errorBody('resource_not_ready', 'Desktop video rotation failed'))
      else if (!res.destroyed) res.destroy()
    } finally {
      source?.fill(0); cover?.fill(0); output?.fill(0)
      this.motionExportBusy = false
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex): void {
    const url = new URL(req.url ?? '/', 'http://nikkisync.local')
    if (url.pathname !== API_ROUTES.websocket || !this.auth.verifyRequest(req)) { socket.destroy(); return }
    if (!this.sockets.upgrade(req, socket)) { socket.destroy(); return }
    const hello: WsEvent = {
      event: 'server.hello',
      protocolVersion: PROTOCOL_VERSION,
      serverId: this.serverId,
      libraryRevision: this.reads.currentRevision(),
      occurredAt: new Date().toISOString()
    }
    this.sockets.send(socket, hello)
  }

  private broadcastJournal(): void {
    if (this.lastBroadcastRevision === this.reads.currentRevision()) return
    const page = this.reads.listChangesAfter(this.lastBroadcastRevision, () => this.accounts.revision(), true)
    if (page.fullResyncRequired) {
      // Existing v1 clients use revision to wake up and ask /changes for the decision.
      this.sockets.broadcast({event:'library.rescan.completed',revision:page.through,
        occurredAt:new Date().toISOString(),changedAssets:0})
    } else {
      for (const row of page.rows) {
        const {type, ...change} = mapChangeRow(row)
        this.sockets.broadcast({event:type, ...change})
      }
    }
    this.lastBroadcastRevision = page.through
  }

  private updateJournalPolling(): void {
    if (!this.sockets.size) {
      if (this.pollTimer) clearInterval(this.pollTimer)
      this.pollTimer = undefined
      return
    }
    if (this.pollTimer || !this.server) return
    // The new subscriber receives server.hello with the current revision.
    // Only changes after that point need broadcasting; older changes use /changes.
    this.lastBroadcastRevision = this.reads.currentRevision()
    this.pollTimer = setInterval(() => {
      try { this.broadcastJournal() }
      catch { /* Keep the cursor and retry on the next tick. Never fall back to unscoped rows. */ }
    }, this.config.journalPollMs)
    this.pollTimer.unref()
  }
}
