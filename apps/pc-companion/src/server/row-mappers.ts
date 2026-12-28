import type {
  AssetDetailResponse,
  AssetSummary,
  ChangeRecord,
  InfinityPhotoMetadata,
  MediaResource,
  NikkiAsset
} from '@nikkisync/protocol'
import { inferInfinityNikkiGameVersion } from './GameVersionCalendar.js'
import {gameVersionEnglishName} from '../wechat/GalleryRuntime.mjs'
import {mediaFingerprint} from './MediaFingerprint.js'

function optionalString(value: unknown): string | undefined {
  return value === null || value === undefined || value === '' ? undefined : String(value)
}

function optionalNumber(value: unknown): number | undefined {
  return value === null || value === undefined ? undefined : Number(value)
}

function publicMetadata(value: InfinityPhotoMetadata | undefined): InfinityPhotoMetadata | undefined {
  if (!value) return undefined
  const title=gameVersionEnglishName(value.identity?.gameVersion)
  if(title)value={...value,identity:{...value.identity,gameVersionEnglishName:title}}
  const raw = value.raw && typeof value.raw === 'object'
    ? { ...(value.raw as Record<string, unknown>) }
    : undefined
  if (raw) {
    if(raw.nativeParamToken || raw.nativeParamPayload || raw.nativeParamNuan5Md5){
      raw.sourceParametersPresent=true
      raw.sourceParametersComplete=Boolean(raw.nativeParamToken&&raw.nativeParamPayload&&raw.nativeParamNuan5Md5)
    }
    // The full game-native payload can be tens of KB and is only required by the PC resolver.
    // Never send it over the LAN API; clients only need canonical decoded metadata and status.
    delete raw.nativeParamPayload
    delete raw.nativeParamNuan5Md5
    delete raw.previousSourceMetadata
    // Decoder responses can include UIDs for other players and are needed only in the PC cache.
    delete raw.nuan5
    delete raw.nikkiGalleryDecoded
    delete raw.resolverResponse
    if (raw.resolver && typeof raw.resolver === 'object' && !Array.isArray(raw.resolver)) {
      const resolver = { ...(raw.resolver as Record<string, unknown>) }
      delete resolver.failureCode
      if (resolver.status === 'failed' && typeof resolver.error === 'string' &&
          ['rejectedPhoto','attemptLimit','networkOrTimeout','transientHttp','rateLimited','accessOrConfiguration','invalidResponse'].includes(resolver.error)) {
        resolver.failureCode = resolver.error
      }
      delete resolver.error
      raw.resolver = resolver
    }
  }
  return raw ? { ...value, raw } as InfinityPhotoMetadata : value
}

function summaryGameVersion(row: Record<string, unknown>): Pick<AssetSummary, 'gameVersion' | 'gameVersionSource'> {
  const rawMetadata = optionalString(row.metadata_json)
  if (rawMetadata) {
    try {
      const metadata = JSON.parse(rawMetadata) as Partial<InfinityPhotoMetadata>
      const value = typeof metadata.identity?.gameVersion === 'string'
        ? metadata.identity.gameVersion.trim()
        : ''
      if (value) return { gameVersion: value, gameVersionSource: 'explicit' }
    } catch {
      // Invalid metadata must not block safe capture-time inference below.
    }
  }

  const inferred = inferInfinityNikkiGameVersion(optionalString(row.captured_at))
  return inferred
    ? { gameVersion: inferred, gameVersionSource: 'inferred' }
    : { gameVersionSource: 'unknown' }
}

export function mapResourceRow(row: Record<string, unknown>): MediaResource {
  return {
    resourceId: String(row.resource_id),
    role: String(row.role) as MediaResource['role'],
    fileName: String(row.file_name),
    mimeType: String(row.mime_type),
    fileExt: String(row.file_ext),
    sizeBytes: Number(row.size_bytes),
    sha256: String(row.sha256),
    ...(optionalNumber(row.width) === undefined ? {} : { width: Number(row.width) }),
    ...(optionalNumber(row.height) === undefined ? {} : { height: Number(row.height) }),
    ...(optionalNumber(row.duration_ms) === undefined ? {} : { durationMs: Number(row.duration_ms) }),
    ...(optionalString(row.modified_at) ? { modifiedAt: String(row.modified_at) } : {})
  }
}

export function mapAssetRow(row: Record<string, unknown>, resourceRows: Record<string, unknown>[]): NikkiAsset {
  const resources = resourceRows.map(mapResourceRow)
  const still = resources.find((resource) => resource.role === 'source_primary' || resource.role === 'source_high_quality')
  const motion = resources.find((resource) => resource.role === 'source_motion')
  let metadata = publicMetadata(optionalString(row.metadata_json)
    ? JSON.parse(String(row.metadata_json)) as InfinityPhotoMetadata
    : undefined)
  // This is an observation of the current PC index, not proof that the
  // original file never contained parameters. Old/offline clients remain safe.
  if (still && row.asset_state === 'ready' && String(row.asset_type) !== 'video') {
    const raw = metadata?.raw as Record<string, unknown> | undefined
    metadata = {
      ...(metadata ?? { schemaVersion: 1, identity: {}, capture: {}, camera: {} }),
      raw: { ...raw, sourceParametersChecked: true,
        ...(!raw?.sourceParametersPresent ? { sourceParametersPresent: false, sourceParametersComplete: false } : {}) }
    } as InfinityPhotoMetadata
  }
  const inferred=summaryGameVersion(row).gameVersion
  const title=gameVersionEnglishName(inferred)
  if(metadata&&title)metadata={...metadata,identity:{...metadata.identity,...(!metadata.identity?.gameVersion&&inferred?{gameVersion:inferred}:{}),gameVersionEnglishName:title}}
  return {
    schemaVersion: 1,
    assetId: String(row.asset_id),
    type: String(row.asset_type) as NikkiAsset['type'],
    state: String(row.asset_state) as NikkiAsset['state'],
    source: {
      game: 'infinity_nikki',
      ...(optionalString(row.uid) ? { uid: String(row.uid) } : {}),
      discoveredAt: String(row.discovered_at),
      ...(optionalString(row.captured_at) ? { capturedAt: String(row.captured_at) } : {})
    },
    resources,
    ...(still && motion ? {
      motion: {
        stillResourceId: still.resourceId,
        motionResourceId: motion.resourceId,
        ...(optionalNumber(row.motion_presentation_timestamp_us) === undefined
          ? {}
          : { presentationTimestampUs: Number(row.motion_presentation_timestamp_us) }),
        ...(optionalString(row.motion_resolver_method) ? {
          resolver: {
            method: String(row.motion_resolver_method) as 'embedded_id' | 'filename' | 'timestamp' | 'heuristic' | 'manual',
            confidence: Number(row.motion_resolver_confidence ?? 0)
          }
        } : {})
      }
    } : {}),
    ...(metadata ? { metadata } : {}),
    revision: Number(row.revision),
    ...(optionalString(row.deleted_at) ? { deletedAt: String(row.deleted_at) } : {})
  }
}

export function mapAssetDetail(row: Record<string, unknown>, resourceRows: Record<string, unknown>[], localClothingIcons = false): AssetDetailResponse {
  const asset = mapAssetRow(row, resourceRows)
  const clothes = asset.metadata?.dressing?.clothes
  if (localClothingIcons && Array.isArray(clothes)) {
    for (const clothing of clothes) {
      if (typeof clothing !== 'object' || !clothing) continue
      const item = clothing as Record<string, unknown>
      delete item.thumbnail
      delete item.thumbnailFallbacks
    }
  }
  return { asset }
}

export function mapAssetSummary(row: Record<string, unknown>, resourceRows: Record<string, unknown>[]): AssetSummary {
  const resources = resourceRows.map(mapResourceRow)
  const visual = resources.find((resource) => resource.role === 'source_high_quality')
    ?? resources.find((resource) => resource.role === 'source_primary')
    ?? resources[0]
  const bestPreview = resources.find((resource) => resource.role === 'derived_preview')
    ?? resources.find((resource) => resource.role === 'source_low_quality')
    ?? resources.find((resource) => resource.role === 'source_primary')
    ?? resources.find((resource) => resource.role === 'source_high_quality')
  const thumbnail = resources.find((resource) => resource.role === 'derived_thumbnail')
  const fullPreview = visual?.mimeType.startsWith('image/') ? visual : bestPreview
  const fingerprint=mediaFingerprint(resourceRows)
  const source=resourceRows.find(r=>r.resource_id===visual?.resourceId)
  const sourcePath=optionalString(source?.source_path)
  const sourceFolder=sourcePath?.replace(/[\\/][^\\/]+$/,'')
  return {
    assetId: String(row.asset_id),
    type: String(row.asset_type) as AssetSummary['type'],
    state: String(row.asset_state) as AssetSummary['state'],
    ...(optionalString(row.captured_at) ? { capturedAt: String(row.captured_at) } : {}),
    ...(optionalString(row.uid) ? { uid: String(row.uid) } : {}),
    revision: Number(row.revision),
    ...(visual?.width === undefined ? {} : { width: visual.width }),
    ...(visual?.height === undefined ? {} : { height: visual.height }),
    hasMotion: String(row.asset_type) === 'motion_photo' && resources.some((resource) => resource.role === 'source_motion'),
    hasMetadata: Boolean(row.metadata_json),
    ...(fingerprint?{mediaFingerprint:fingerprint}:{}),
    ...(sourcePath?{sourcePath,sourceFolder:sourceFolder??''}:{}),
    ...(visual?.sizeBytes===undefined?{}:{sizeBytes:visual.sizeBytes}),
    ...(resources.find((resource) => resource.role === 'derived_thumbnail')?.resourceId
      ? { thumbnailResourceId: resources.find((resource) => resource.role === 'derived_thumbnail')!.resourceId }
      : {}),
    ...(bestPreview?.resourceId ? { previewResourceId: bestPreview.resourceId } : {}),
    ...(thumbnail?.sha256 ? { thumbnailSha256: thumbnail.sha256 } : {}),
    ...(bestPreview?.sha256 ? { previewSha256: bestPreview.sha256 } : {}),
    ...(fullPreview?.resourceId ? { fullPreviewResourceId: fullPreview.resourceId, fullPreviewSha256: fullPreview.sha256 } : {}),
    ...summaryGameVersion(row)
  }
}

export function mapChangeRow(row: Record<string, unknown>): ChangeRecord {
  return {
    revision: Number(row.revision),
    type: String(row.event_type) as ChangeRecord['type'],
    assetId: String(row.asset_id),
    occurredAt: String(row.occurred_at)
  }
}
