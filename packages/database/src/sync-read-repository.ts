import type { DatabaseManager } from './database-manager.js'

export interface AssetPageQuery {
  limit: number
  cursorTime?: string
  cursorAssetId?: string
  assetType?: string
  afterRevision?: number
  includeDeleted?: boolean
}

export interface SyncSourceScope {key:string;pathPrefixes:readonly string[]}
interface JournalWindow {
  rows: Record<string, unknown>[]
  current: number
  through: number
  fullResyncRequired: boolean
}

// A reassigned LIVE file may have removed the last path proving the old asset's
// source. Check its tombstone even when reading an earlier event for that ID.
function uncertainScope(row: Record<string, unknown>, hasRoots: boolean): boolean {
  if (!row.known) return true
  try {
    if (hasRoots && row.tombstone && JSON.parse(String(row.tombstone))?.reason === 'obsolete_motion_association') return true
    if (row.shared || row.event_type !== 'asset.updated' || !row.payload_json) return false
    const payload = JSON.parse(String(row.payload_json))
    // Older reconciliation records did not distinguish moves from metadata edits.
    if (payload?.resourceCount === undefined) return false
    return payload.scopeChange !== 'none' && !(payload.scopeChange === 'path' && !hasRoots)
  } catch { return true }
}
/** Prefixes are normalized path keys, and all values remain bound parameters. */
export function sourceScopePredicate(prefixes:readonly string[]):{sql:string;args:(string|number)[]}{
  if(!prefixes.length)return {sql:'0=1',args:[]}
  const args:(string|number)[]=[]
  const paths=prefixes.map(root=>{const prefix=root.replace(/\/+$/,'')+'/';args.push(root,prefix.length,prefix);return '(scope_resource.path_key=? OR substr(scope_resource.path_key,1,?)=?)'})
  return {sql:`EXISTS(SELECT 1 FROM resources scope_resource WHERE scope_resource.asset_id=assets.asset_id AND (${paths.join(' OR ')}))`,args}
}

export class SyncReadRepository {
  // Process-local rollback. Never cache a sharing decision or rows across requests.
  private readonly batchReads = process.env.NIKKISYNC_BATCH_RESOURCES !== '0'

  constructor(private readonly database: DatabaseManager,private readonly allowedUids?:()=>readonly string[]|undefined,private readonly sourceGroups?:()=>readonly SyncSourceScope[]) {}

  private scope():{sql:string;args:(string|number)[];restricted?:boolean;hasRoots?:boolean;empty?:boolean}{
    const uids=this.allowedUids?.()
    if(uids===undefined)return {sql:'1=1',args:[]}
    const groups=this.sourceGroups?.()??[],normal=uids.filter(uid=>!uid.startsWith('source:'))
    const clauses:string[]=[],args:(string|number)[]=[]
    if(normal.length){const other=sourceScopePredicate(groups.flatMap(group=>[...group.pathPrefixes]));clauses.push(`(COALESCE(uid,'') IN (${normal.map(()=>'?').join(',')}) AND NOT (${other.sql}))`);args.push(...normal,...other.args)}
    for(const group of groups)if(uids.includes(group.key)){const match=sourceScopePredicate(group.pathPrefixes);clauses.push(`(${match.sql})`);args.push(...match.args)}
    return {sql:clauses.length?'('+clauses.join(' OR ')+')':'0=1',args,restricted:true,hasRoots:groups.length>0,empty:!clauses.length}
  }

  currentRevision(): number {
    const row = this.database.connection.prepare(
      'SELECT library_revision FROM library_state WHERE id = 1'
    ).get() as { library_revision: number }
    return row.library_revision
  }

  listAssets(query: AssetPageQuery): Record<string, unknown>[] {
    const where: string[] = []
    const args: Array<string | number> = []
    const scope=this.scope();where.push(scope.sql);args.push(...scope.args)
    if (!query.includeDeleted) where.push("asset_state <> 'deleted'")
    if (query.assetType) { where.push('asset_type = ?'); args.push(query.assetType) }
    if (query.afterRevision !== undefined) { where.push('revision > ?'); args.push(query.afterRevision) }
    if (query.cursorTime !== undefined && query.cursorAssetId !== undefined) {
      // A leading range lets SQLite seek idx_assets_gallery_order on deep pages.
      // The tie breaker still advances in ascending asset_id order.
      where.push(this.batchReads
        ? '(COALESCE(captured_at, discovered_at) <= ? AND (COALESCE(captured_at, discovered_at) < ? OR asset_id > ?))'
        : '(COALESCE(captured_at, discovered_at) < ? OR (COALESCE(captured_at, discovered_at) = ? AND asset_id > ?))')
      args.push(query.cursorTime, query.cursorTime, query.cursorAssetId)
    }
    // A handful of updates can be anywhere in the gallery. Avoid walking the
    // entire sort index, but only force a sort for a bounded revision interval.
    const recent = this.batchReads && query.afterRevision !== undefined && query.afterRevision > 0 &&
      this.currentRevision() - query.afterRevision <= 1000
    return this.database.connection.prepare(`
      SELECT * FROM assets${recent ? ' INDEXED BY idx_assets_revision' : ''}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY COALESCE(captured_at, discovered_at) DESC, asset_id ASC
      LIMIT ?
    `).all(...args, query.limit) as Record<string, unknown>[]
  }

  listSuitSearchAssets(): Record<string, unknown>[] {
    const scope=this.scope()
    return this.database.connection.prepare(`
      SELECT * FROM assets
      WHERE asset_state <> 'deleted' AND metadata_json IS NOT NULL AND ${scope.sql}
      ORDER BY COALESCE(captured_at, discovered_at) DESC, asset_id ASC
    `).all(...scope.args) as Record<string, unknown>[]
  }

  listSuitSearchResources(): Record<string, unknown>[] {
    const scope=this.scope()
    return this.database.connection.prepare(`
      SELECT resources.* FROM resources JOIN assets ON assets.asset_id=resources.asset_id
      WHERE ${scope.sql}
      ORDER BY resources.asset_id ASC, resources.role ASC, resources.resource_id ASC
    `).all(...scope.args) as Record<string, unknown>[]
  }

  getAsset(assetId: string): Record<string, unknown> | undefined {
    const scope=this.scope()
    return this.database.connection.prepare(`SELECT * FROM assets WHERE asset_id = ? AND ${scope.sql}`).get(assetId,...scope.args) as Record<string, unknown> | undefined
  }

  listResources(assetId: string): Record<string, unknown>[] {
    if(this.allowedUids&&!this.getAsset(assetId))return []
    return this.database.connection.prepare('SELECT * FROM resources WHERE asset_id = ? ORDER BY role ASC, resource_id ASC').all(assetId) as Record<string, unknown>[]
  }

  /** Recheck sharing scope even for IDs supplied independently of listAssets.
   * Missing, restricted and resource-less IDs all have no map entry.
   * Callers must iterate the original page to preserve the gallery order. */
  listResourcesForAssets(assetIds: readonly string[], options: {readyOnly?: boolean} = {}): Map<string, Record<string, unknown>[]> {
    const grouped = new Map<string, Record<string, unknown>[]>()
    const ids = [...new Set(assetIds)]
    if (!ids.length) return grouped
    if (!this.batchReads) {
      for (const id of ids) {
        if (options.readyOnly && this.getAsset(id)?.asset_state !== 'ready') continue
        const rows = this.listResources(id)
        if (rows.length) grouped.set(id, rows)
      }
      return grouped
    }
    const scope = this.scope()
    // 500 IDs leave room for the account selection and source prefix bindings.
    for (let start = 0; start < ids.length; start += 500) {
      const chunk = ids.slice(start, start + 500)
      const rows = this.database.connection.prepare(`
        SELECT resources.* FROM resources JOIN assets ON assets.asset_id = resources.asset_id
        WHERE resources.asset_id IN (${chunk.map(() => '?').join(',')}) AND ${scope.sql}
        ${options.readyOnly ? "AND assets.asset_state = 'ready'" : ''}
        ORDER BY resources.asset_id ASC, resources.role ASC, resources.resource_id ASC
      `).all(...chunk, ...scope.args)
      for (const row of rows) {
        const key = String(row.asset_id)
        const existing = grouped.get(key)
        if (existing) existing.push(row)
        else grouped.set(key, [row])
      }
    }
    return grouped
  }

  getResource(assetId: string, resourceId: string): Record<string, unknown> | undefined {
    if(this.allowedUids&&!this.getAsset(assetId))return undefined
    return this.database.connection.prepare('SELECT * FROM resources WHERE asset_id = ? AND resource_id = ?').get(assetId, resourceId) as Record<string, unknown> | undefined
  }

  /** Scope resolution can itself journal a source-root change. Read both revisions afterwards. */
  listChangesAfter(after: number, scopeRevision: () => number, singleBatch = false): JournalWindow {
    const scope = this.scope()
    const current = this.currentRevision()
    const reset = (): JournalWindow => ({rows: [], current, through: current, fullResyncRequired: true})
    if (after > current || after < scopeRevision()) return reset()
    // After the scope fence a client with no shared groups already has an empty library.
    if (after === current || scope.empty) return {rows: [], current, through: current, fullResyncRequired: false}

    const tombstone = scope.hasRoots
      ? "(SELECT payload_json FROM change_journal WHERE revision=assets.revision AND assets.asset_state='deleted')"
      : 'NULL'
    const select = scope.restricted
      ? `SELECT j.*, assets.asset_id IS NOT NULL AS known, ${scope.sql} AS shared, ${tombstone} AS tombstone
           FROM change_journal j LEFT JOIN assets ON assets.asset_id=j.asset_id`
      : 'SELECT j.* FROM change_journal j'
    const query = this.database.connection.prepare(`${select} WHERE j.revision>? AND j.revision<=? ORDER BY j.revision LIMIT 1000`)
    const rows: Record<string, unknown>[] = []
    let through = after
    // HTTP may have to walk multiple completely hidden chunks. Only an empty
    // page that has reached the global head can advance a v1 client's snapshot.
    // WS keeps a separate private cursor and can continue on its next tick.
    while (through < current) {
      const batch = query.all(...scope.args, through, current) as Record<string, unknown>[]
      if (!batch.length) return reset()
      for (const row of batch) {
        if (row.revision !== through + 1 || row.asset_id === '__sync_account_scope__') return reset()
        if (scope.restricted && uncertainScope(row, !!scope.hasRoots)) return reset()
        through++
        if (!scope.restricted || row.shared) rows.push(row)
        if (rows.length === 1000) break
      }
      if (singleBatch || rows.length === 1000) break
    }
    return {rows, current, through, fullResyncRequired: false}
  }
}
