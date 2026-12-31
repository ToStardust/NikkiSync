import { ResourceRepository, SyncReadRepository, type DatabaseManager } from '@nikkisync/database'

export interface RemotePhotoResource {
  resourceId: string
  assetId: string
  fileName: string
  mimeType: string
  sizeBytes: number
  capturedAt?: string
  previewResourceId?: string
}

export interface RemoteSelectionPage { items: RemotePhotoResource[]; nextCursor?: string }

export interface LocalRemotePhotoResource extends RemotePhotoResource {
  sourcePath: string
  sha256: string
}

function eligiblePhoto(row: Record<string, unknown>): boolean {
  return row.stable_state === 'stable'
    && (row.role === 'source_primary' || row.role === 'source_high_quality')
    && (row.mime_type === 'image/jpeg' || row.mime_type === 'image/png')
}

/** Local index readers share the picker policy. Only describePhoto is used on the wire. */
export function selectPhotoRows(rows: Record<string, unknown>[]) {
  const eligible = rows.filter(eligiblePhoto)
  return {
    preferred: eligible.find(row => row.role === 'source_high_quality') ?? eligible[0],
    preview: eligible[0]
  }
}

function describePhoto(row: Record<string, unknown>): RemotePhotoResource {
  return {
    resourceId: String(row.resource_id),
    assetId: String(row.asset_id),
    fileName: String(row.file_name),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes)
  }
}

export class RemoteFileProvider {
  private readonly resources: ResourceRepository
  private readonly reads: SyncReadRepository

  constructor(database: DatabaseManager, reads = new SyncReadRepository(database)) {
    this.resources = new ResourceRepository(database)
    this.reads = reads
  }

  getPhoto(resourceId: string): LocalRemotePhotoResource | undefined {
    const row = this.resources.getById(resourceId)
    if (!row || !eligiblePhoto(row)) return undefined
    const assetId = String(row.asset_id)
    const asset = this.reads.getAsset(assetId)
    if (!asset || asset.asset_type !== 'photo' || asset.asset_state !== 'ready') return undefined
    return {
      ...describePhoto(row),
      sourcePath: String(row.source_path),
      sha256: String(row.sha256)
    }
  }

  listPhotos(cursor?: string): RemoteSelectionPage {
    let after: { t: string; id: string } | undefined
    if (cursor) {
      try {
        const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>
        if (cursor.length > 1024 || typeof value.t !== 'string' || typeof value.id !== 'string') throw new Error()
        after = { t: value.t, id: value.id }
      } catch { throw new Error('Invalid photo cursor') }
    }
    const rows = this.reads.listAssets({ limit: 61, assetType: 'photo', ...(after ? { cursorTime: after.t, cursorAssetId: after.id } : {}) })
    const page = rows.slice(0, 60)
    const grouped = this.reads.listResourcesForAssets(page.map(asset => String(asset.asset_id)))
    const items = page.flatMap((asset) => {
      if (asset.asset_type !== 'photo' || asset.asset_state !== 'ready') return []
      const {preferred, preview} = selectPhotoRows(grouped.get(String(asset.asset_id)) ?? [])
      if (!preferred || !preview) return []
      return [{ ...describePhoto(preferred), capturedAt: String(asset.captured_at ?? asset.discovered_at), previewResourceId: String(preview.resource_id) }]
    })
    const last = page.at(-1)
    return { items, ...(rows.length > 60 && last ? {
      nextCursor: Buffer.from(JSON.stringify({ t: String(last.captured_at ?? last.discovered_at), id: String(last.asset_id) })).toString('base64url')
    } : {}) }
  }
}
