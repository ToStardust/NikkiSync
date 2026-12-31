import type { AssetState } from '@nikkisync/core'
import {toPathKey} from '@nikkisync/core'
import { ChangeJournalRepository } from './change-journal-repository.js'
import type { DatabaseManager } from './database-manager.js'
import type { AssetReconcileInput, AssetReconcileResult, AssetReconcileScanContext, CreateAssetInput } from './models.js'

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function mergeMetadata(base: unknown, incoming: unknown): unknown {
  if (!isObject(base)) return incoming
  if (!isObject(incoming)) return incoming === undefined ? base : incoming
  const result: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(incoming)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    result[key] = isObject(value) && isObject(result[key]) ? mergeMetadata(result[key], value) : value
  }
  return result
}

/** Keep the preceding source's metadata locally, but never attach it to new image bytes. */
function metadataForReplacement(value:unknown):unknown {
  if(!isObject(value))return undefined
  const previous={...value}
  if(isObject(previous.raw)){const raw={...previous.raw};delete raw.previousSourceMetadata;previous.raw=raw}
  const retained={...value}
  for(const key of ['identity','capture','camera','pose','filter','lighting','photography','nikki','dressing','interactions','location','raw'])delete retained[key]
  retained.raw={previousSourceMetadata:previous}
  return retained
}

export class AssetRepository {
  private readonly journal: ChangeJournalRepository

  constructor(private readonly database: DatabaseManager) {
    this.journal = new ChangeJournalRepository(database)
  }

  /** Read only: retain existing owners when a scan cannot safely resolve a path collision. */
  ownersForPaths(pathKeys: readonly string[]): string[] {
    const query = this.database.connection.prepare('SELECT asset_id FROM resources WHERE path_key = ?')
    return [...new Set(pathKeys.map(key => query.get(key)?.asset_id).filter((id): id is string => typeof id === 'string'))]
  }

  readyOriginalSources(): Array<{ source_path: string; sha256: string }> {
    return this.database.connection.prepare(`
      SELECT r.source_path, r.sha256 FROM resources r JOIN assets a ON a.asset_id = r.asset_id
      WHERE a.asset_state = 'ready' AND r.stable_state = 'stable' AND r.role = 'source_high_quality'
    `).all()
  }

  create(input: CreateAssetInput): number {
    return this.database.transaction(() => {
      const now = input.createdAt ?? new Date().toISOString()
      const revision = this.journal.record('asset.created', input.assetId)
      this.database.connection.prepare(`
        INSERT INTO assets (
          asset_id, asset_type, asset_state, game, uid, captured_at, discovered_at,
          metadata_schema_version, metadata_json, motion_presentation_timestamp_us,
          motion_resolver_method, motion_resolver_confidence, revision,
          created_at, updated_at
        ) VALUES (?, ?, ?, 'infinity_nikki', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.assetId,
        input.assetType,
        input.assetState ?? 'resolving',
        input.uid ?? null,
        input.capturedAt ?? null,
        input.discoveredAt,
        input.metadataSchemaVersion ?? null,
        input.metadata === undefined ? null : JSON.stringify(input.metadata),
        input.motionPresentationTimestampUs ?? null,
        input.motionResolverMethod ?? null,
        input.motionResolverConfidence ?? null,
        revision,
        now,
        now
      )
      return revision
    })
  }

  /** Idempotently reconcile an asset and all currently observed source resources. */
  reconcile(input: AssetReconcileInput, scan?: AssetReconcileScanContext): AssetReconcileResult {
    return this.database.transaction(() => {
      const now = input.createdAt ?? new Date().toISOString()
      const existing = this.getById(input.assetId)
      const existingResources = this.database.connection.prepare(
        'SELECT * FROM resources WHERE asset_id = ? ORDER BY resource_id'
      ).all(input.assetId) as Array<Record<string, unknown>>
      const resourceById = new Map(existingResources.map((row) => [String(row.resource_id), row]))
      const expectedIds = new Set(input.resources.map((resource) => resource.resourceId))
      const existingMetadata = existing?.metadata_json ? JSON.parse(String(existing.metadata_json)) : undefined
      const roles=['source_high_quality','source_primary','source_motion']
      const oldSource=roles.map(role=>existingResources.find(row=>row.role===role)).find(Boolean)
      const newSource=roles.map(role=>input.resources.find(row=>row.role===role)).find(Boolean)
      const sourceChanged=!!scan&&!!oldSource&&!!newSource&&String(oldSource.sha256)!==newSource.sha256
      const metadataBase=sourceChanged?metadataForReplacement(existingMetadata):existingMetadata
      const mergedMetadata = input.metadata === undefined ? metadataBase : mergeMetadata(metadataBase, input.metadata)
      const mergedMetadataJson = mergedMetadata === undefined ? null : JSON.stringify(mergedMetadata)
      const metadataSchemaVersion = input.metadataSchemaVersion ??
        (existing?.metadata_schema_version === null || existing?.metadata_schema_version === undefined
          ? undefined : Number(existing.metadata_schema_version))
      const capturedAt = input.capturedAt === null ? null : input.capturedAt ??
        (existing?.captured_at === null || existing?.captured_at === undefined ? undefined : String(existing.captured_at))
      const metadataChanged = String(existing?.metadata_json ?? '') !== String(mergedMetadataJson ?? '') ||
        Number(existing?.metadata_schema_version ?? 0) !== Number(metadataSchemaVersion ?? 0)
      const assetChanged = !existing ||
        String(existing.asset_type) !== input.assetType ||
        String(existing.uid ?? '') !== String(input.uid ?? '') ||
        String(existing.captured_at ?? '') !== String(capturedAt ?? '') ||
        String(existing.asset_state) === 'deleted' || metadataChanged
      const resourcesChanged = input.resources.some((resource) => {
        const row = resourceById.get(resource.resourceId)
        if (!row) return true
        return Number(row.size_bytes) !== resource.sizeBytes ||
          String(row.sha256 ?? '') !== resource.sha256 ||
          String(row.modified_at ?? '') !== String(resource.modifiedAt ?? '') ||
          String(row.stable_state) !== (resource.stableState ?? 'stable') ||
          String(row.path_key) !== resource.pathKey
      }) || existingResources.some((row) => !expectedIds.has(String(row.resource_id)) && String(row.stable_state) !== 'missing')

      if (existing && !assetChanged && !resourcesChanged) return { kind: 'unchanged' }

      // A completed scan can replace an obsolete LIVE association, or change an
      // external pair into independent media (and back). Transfer only the exact
      // same source bytes and UID; never take resources from an active snapshot.
      const supersededChanges: Array<{ assetId: string; revision: number }> = []
      if (scan) for (const resource of input.resources) {
        if (!['source_motion','source_primary','source_high_quality'].includes(resource.role) || resourceById.has(resource.resourceId)) continue
        if (toPathKey(resource.sourcePath) !== resource.pathKey || !scan.completedRoots.some(root => resource.pathKey.startsWith(toPathKey(root) + '/'))) continue
        const old = this.database.connection.prepare(`SELECT r.resource_id,r.asset_id,r.role,r.mime_type,r.sha256,r.size_bytes,r.source_path,a.asset_type,a.uid,a.asset_state
          FROM resources r JOIN assets a ON a.asset_id=r.asset_id WHERE r.path_key=? AND r.asset_id<>?`).get(resource.pathKey,input.assetId)
        const motionTransfer=resource.role==='source_motion'&&old?.role==='source_motion'&&['video','motion_photo'].includes(input.assetType)&&['video','motion_photo'].includes(String(old?.asset_type))
        const imageTransfer=['source_primary','source_high_quality'].includes(resource.role)&&['source_primary','source_high_quality'].includes(String(old?.role))&&String(old?.mime_type).startsWith('image/')&&resource.mimeType.startsWith('image/')&&['photo','motion_photo'].includes(input.assetType)&&['photo','motion_photo'].includes(String(old?.asset_type))
        if (!old || !(motionTransfer||imageTransfer) || scan.activeAssetIds.has(String(old.asset_id))
          || String(old.uid ?? '') !== String(input.uid ?? '') || old.sha256 !== resource.sha256 || Number(old.size_bytes) !== resource.sizeBytes
          || toPathKey(String(old.source_path)) !== resource.pathKey) continue
        // FK cascade removes candidates referring to the obsolete resource only.
        // Source files, old asset metadata, pairings and organizer records remain.
        this.database.connection.prepare('DELETE FROM resources WHERE resource_id=?').run(old.resource_id)
        if (old.asset_state !== 'deleted') {
          const revision=this.journal.record('asset.deleted',String(old.asset_id),{reason:'obsolete_motion_association'},now)
          this.database.connection.prepare("UPDATE assets SET asset_state='deleted',deleted_at=?,revision=?,updated_at=? WHERE asset_id=?").run(now,revision,now,old.asset_id)
          this.database.connection.prepare("UPDATE resources SET stable_state='missing',updated_at=? WHERE asset_id=?").run(now,old.asset_id)
          supersededChanges.push({assetId:String(old.asset_id),revision})
        }
      }

      const event = existing ? 'asset.updated' : 'asset.created'
      // Journal-local evidence only. Never copy previous UIDs or paths to the feed.
      const scopeChange = !existing ? undefined
        : String(existing.uid ?? '') !== String(input.uid ?? '') ? 'uid'
        : input.resources.some(r => resourceById.get(r.resourceId)?.path_key !== r.pathKey) ? 'path' : 'none'
      const revision = this.journal.record(event, input.assetId, {
        resourceCount: input.resources.length,
        assetType: input.assetType,
        scopeChange
      }, now)
      if (!existing) {
        this.database.connection.prepare(`
          INSERT INTO assets (
            asset_id, asset_type, asset_state, game, uid, captured_at, discovered_at,
            metadata_schema_version, metadata_json, motion_presentation_timestamp_us,
            motion_resolver_method, motion_resolver_confidence, revision,
            created_at, updated_at
          ) VALUES (?, ?, ?, 'infinity_nikki', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          input.assetId, input.assetType, input.assetState ?? 'ready', input.uid ?? null,
          capturedAt ?? null, input.discoveredAt, metadataSchemaVersion ?? null,
          mergedMetadataJson,
          input.motionPresentationTimestampUs ?? null, input.motionResolverMethod ?? null,
          input.motionResolverConfidence ?? null, revision, now, now
        )
      } else {
        this.database.connection.prepare(`
          UPDATE assets SET asset_type = ?, asset_state = ?, uid = ?, captured_at = ?,
            discovered_at = ?, metadata_schema_version = ?, metadata_json = ?,
            motion_presentation_timestamp_us = ?, motion_resolver_method = ?,
            motion_resolver_confidence = ?, deleted_at = NULL, revision = ?, updated_at = ?
          WHERE asset_id = ?
        `).run(
          input.assetType, input.assetState ?? 'ready', input.uid ?? null, capturedAt ?? null,
          input.discoveredAt, metadataSchemaVersion ?? null,
          mergedMetadataJson,
          input.motionPresentationTimestampUs ?? null, input.motionResolverMethod ?? null,
          input.motionResolverConfidence ?? null, revision, now, input.assetId
        )
      }

      const upsert = this.database.connection.prepare(`
        INSERT INTO resources (
          resource_id, asset_id, role, file_name, source_path, path_key, mime_type, file_ext,
          size_bytes, sha256, width, height, duration_ms, modified_at, birth_time,
          stable_state, is_derived, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(resource_id) DO UPDATE SET
          role=excluded.role, file_name=excluded.file_name, source_path=excluded.source_path,
          path_key=excluded.path_key, mime_type=excluded.mime_type, file_ext=excluded.file_ext,
          size_bytes=excluded.size_bytes, sha256=excluded.sha256, width=excluded.width,
          height=excluded.height, duration_ms=excluded.duration_ms, modified_at=excluded.modified_at,
          birth_time=excluded.birth_time, stable_state=excluded.stable_state,
          is_derived=excluded.is_derived, updated_at=excluded.updated_at
      `)
      for (const resource of input.resources) {
        upsert.run(
          resource.resourceId, resource.assetId, resource.role, resource.fileName, resource.sourcePath,
          resource.pathKey, resource.mimeType, resource.fileExt, resource.sizeBytes, resource.sha256,
          resource.width ?? null, resource.height ?? null, resource.durationMs ?? null,
          resource.modifiedAt ?? null, resource.birthTime ?? null, resource.stableState ?? 'stable',
          resource.isDerived ? 1 : 0, resource.createdAt ?? now, now
        )
      }
      if (input.candidates) {
        const candidateUpsert = this.database.connection.prepare(`
          INSERT INTO resolver_candidates (
            still_resource_id, motion_resource_id, score, confidence, reasons_json, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(still_resource_id, motion_resource_id) DO UPDATE SET
            score=excluded.score, confidence=excluded.confidence, reasons_json=excluded.reasons_json,
            status=excluded.status, updated_at=excluded.updated_at
        `)
        for (const candidate of input.candidates) {
          candidateUpsert.run(candidate.stillResourceId, candidate.motionResourceId, candidate.score, candidate.confidence,
            JSON.stringify(candidate.reasons), candidate.status ?? 'pending', now, now)
        }
      }
      this.database.connection.prepare(
        `UPDATE resources SET stable_state = 'missing', updated_at = ? WHERE asset_id = ? AND resource_id NOT IN (${input.resources.length ? input.resources.map(() => '?').join(',') : "''"})`
      ).run(now, input.assetId, ...input.resources.map((resource) => resource.resourceId))
      return { kind: existing ? 'updated' : 'created', revision, ...(supersededChanges.length ? {supersededChanges} : {}) }
    })
  }

  /** Mark assets whose source paths belong to the scan roots but were not observed. */
  markMissingByRoots(observedAssetIds: Iterable<string>, roots: string[]): Array<{ assetId: string; revision: number }> {
    const observed = new Set(observedAssetIds)
    return this.database.transaction(() => {
      const rows = this.database.connection.prepare(
        `SELECT DISTINCT a.asset_id FROM assets a JOIN resources r ON r.asset_id = a.asset_id
         WHERE a.asset_state <> 'deleted' AND (${roots.map(() => 'instr(r.path_key, ?) = 1').join(' OR ') || '0'})`
      ).all(...roots.map((root) => toPathKey(root)+'/')) as Array<Record<string, unknown>>
      const result: Array<{ assetId: string; revision: number }> = []
      for (const row of rows) {
        const assetId = String(row.asset_id)
        if (observed.has(assetId)) continue
        const revision = this.journal.record('asset.deleted', assetId, { reason: 'source_missing' })
        this.database.connection.prepare("UPDATE assets SET asset_state='deleted', deleted_at=?, revision=?, updated_at=? WHERE asset_id=?")
          .run(new Date().toISOString(), revision, new Date().toISOString(), assetId)
        this.database.connection.prepare("UPDATE resources SET stable_state='missing', updated_at=? WHERE asset_id=?")
          .run(new Date().toISOString(), assetId)
        result.push({ assetId, revision })
      }
      return result
    })
  }

  getById(assetId: string): Record<string, unknown> | undefined {
    return (this.database.connection.prepare('SELECT * FROM assets WHERE asset_id = ?').get(assetId) ?? undefined) as
      | Record<string, unknown>
      | undefined
  }

  list(): Record<string, unknown>[] {
    return this.database.connection.prepare(
      'SELECT * FROM assets ORDER BY captured_at DESC, asset_id ASC'
    ).all() as Record<string, unknown>[]
  }

  /** Return the indexed asset count without materializing metadata or resource rows. */
  count(): number {
    return Number(this.database.connection.prepare('SELECT COUNT(*) AS count FROM assets').get()?.count ?? 0)
  }

  countVisible():number{return Number(this.database.connection.prepare("SELECT COUNT(*) AS count FROM assets WHERE asset_state<>'deleted'").get()?.count??0)}

  updateState(assetId: string, state: AssetState, updatedAt = new Date().toISOString()): number {
    return this.database.transaction(() => {
      if (!this.getById(assetId)) throw new Error(`Asset not found: ${assetId}`)
      const revision = this.journal.record('asset.updated', assetId, { state }, updatedAt)
      this.database.connection.prepare(
        'UPDATE assets SET asset_state = ?, revision = ?, updated_at = ? WHERE asset_id = ?'
      ).run(state, revision, updatedAt, assetId)
      return revision
    })
  }

  /** Merge user-editable canonical metadata without mutating any source media file. */
  updateMetadata(assetId: string, patch: unknown, updatedAt = new Date().toISOString()): number {
    return this.database.transaction(() => {
      const existing = this.getById(assetId)
      if (!existing) throw new Error(`Asset not found: ${assetId}`)
      const current = existing.metadata_json ? JSON.parse(String(existing.metadata_json)) : undefined
      const merged = mergeMetadata(current, patch)
      const revision = this.journal.record('asset.updated', assetId, { metadata: true }, updatedAt)
      this.database.connection.prepare(
        'UPDATE assets SET metadata_schema_version = ?, metadata_json = ?, revision = ?, updated_at = ? WHERE asset_id = ?'
      ).run(1, JSON.stringify(merged ?? {}), revision, updatedAt, assetId)
      return revision
    })
  }

  /** Assets that contain a native Infinity Nikki token. Resolver service decides whether cached enrichment is current. */
  listMetadataResolutionCandidates(limit = 50, after?: { discoveredAt: string; assetId: string }): Array<Record<string, unknown>> {
    return this.database.connection.prepare(`
      SELECT * FROM assets
      WHERE asset_state <> 'deleted'
        AND uid IS NOT NULL
        AND metadata_json IS NOT NULL
        AND json_extract(metadata_json, '$.raw.nativeParamToken') IS NOT NULL
        ${after ? 'AND (discovered_at > ? OR (discovered_at = ? AND asset_id > ?))' : ''}
      ORDER BY discovered_at ASC, asset_id ASC
      LIMIT ?
    `).all(...(after ? [after.discoveredAt, after.discoveredAt, after.assetId, limit] : [limit])) as Array<Record<string, unknown>>
  }

  softDelete(assetId: string, deletedAt = new Date().toISOString()): number {
    return this.database.transaction(() => {
      if (!this.getById(assetId)) throw new Error(`Asset not found: ${assetId}`)
      const revision = this.journal.record('asset.deleted', assetId, undefined, deletedAt)
      this.database.connection.prepare(
        "UPDATE assets SET asset_state = 'deleted', deleted_at = ?, revision = ?, updated_at = ? WHERE asset_id = ?"
      ).run(deletedAt, revision, deletedAt, assetId)
      return revision
    })
  }

  /** Maintenance-only physical deletion; normal sync deletion must use softDelete(). */
  hardDelete(assetId: string): void {
    this.database.connection.prepare('DELETE FROM assets WHERE asset_id = ?').run(assetId)
  }
}
