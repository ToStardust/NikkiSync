import { AssetRepository, DatabaseManager } from '@nikkisync/database'
import path from 'node:path'
import {realpath} from 'node:fs/promises'
import { FileStabilityGuard } from './FileStabilityGuard.js'
import { ScannerDiscovery } from './ScannerDiscovery.js'
import { ScannerWatcher } from './ScannerWatcher.js'
import { ScanCoordinator } from './ScanCoordinator.js'
import { ScanReconciler } from './ScanReconciler.js'
import { ScanProgressTracker } from './ScanProgressTracker.js'
import {idFor} from './ExtraScanDirectories.js'
import {gamePlayUid,isNativePhotoSource} from './NativePhotoLayout.js'
import type { DiscoveredResource, ExtraScanRoot, ScannerConfig, ScannerMetrics, ScannerStatus, ScanResult } from './types.js'

const inScreenShot = (file: string): boolean => /[/\\]ScreenShot[/\\]/i.test(file)
const captureName = (file: string): string | undefined => {
  // The complete game-generated name includes a subsecond capture identifier.
  return /^(\d{4}_\d{2}_\d{2}_\d{2}_\d{2}_\d{2}_\d+)\.jpe?g$/i.exec(path.basename(file))?.[1]
}

export class ScannerService {
  private status: ScannerStatus = 'stopped'; private installation?: Awaited<ReturnType<ScannerDiscovery['discover']>>
  private watcher: ScannerWatcher | undefined; private coordinator: ScanCoordinator; private reconciler: ScanReconciler
  private lastScan: ScanResult | undefined
  private progress: ScanProgressTracker | undefined
  private readonly pendingRoots = new Map<string, string>()
  private pendingWaiters: Array<{ resolve: (result: ScanResult) => void; reject: (error: unknown) => void }> = []
  private draining: Promise<void> | undefined
  private refreshing:Promise<void>|undefined
  private stopping=false
  private extraDirectories:ExtraScanRoot[]=[]
  private nativeImages=new Map<string,{imageHash:string;sha256:string;hasParameters:boolean}>()
  private exportImages=new Map<string,{path:string;size:number;sha256:string;imageHash:string}>()
  private exportsByImage=new Map<string,Array<{path:string;size:number;sha256:string}>>()
  exactExportCopies(source:string){const image=this.nativeImages.get(source);return image?(this.exportsByImage.get(image.imageHash)??[]).map(file=>({...file})):[]}
  verifiedExportCopies(): ReadonlyMap<string, string> {
    const nativeHashes = this.indexedNativeHashes()
    const copies = new Map<string, string>()
    for (const hash of nativeHashes) {
      for (const copy of this.exportsByImage.get(hash) ?? []) copies.set(copy.path, copy.sha256)
    }
    return copies
  }
  private indexedNativeHashes(): Set<string> {
    const hashes = new Set<string>()
    if (this.nativeImages.size===0 || this.exportsByImage.size===0) return hashes
    for (const row of new AssetRepository(this.database).readyOriginalSources()) {
      const native = this.nativeImages.get(row.source_path)
      if (native?.sha256===row.sha256 && this.exportsByImage.has(native.imageHash)) hashes.add(native.imageHash)
    }
    return hashes
  }
  private indexedNativeCaptureNames(): Set<string> {
    const photoRoots = this.installation?.photoRoots ?? []
    const candidates = new Map<string, boolean>()
    for (const row of new AssetRepository(this.database).readyOriginalSources()) {
      const source = row.source_path
      if (!photoRoots.some(root => within(source, root)) || !gamePlayUid(source)
          || !/^NikkiPhotos_HighQuality$/i.test(path.basename(path.dirname(source)))) continue
      const name = captureName(source)
      const native = this.nativeImages.get(source)
      // Reconciliation removes missing rows after selecting exports. The scan's
      // live resource map already excludes originals that disappeared this pass.
      if (!name || native?.sha256 !== row.sha256) continue
      // Ambiguous names across accounts remain visible. Only a unique indexed
      // original with a valid native parameter envelope can hide its export.
      candidates.set(name, !candidates.has(name) && native.hasParameters)
    }
    return new Set([...candidates].filter(([, preferred]) => preferred).map(([name]) => name))
  }
  private watcherHolds=0
  private deferredWatchPaths=new Set<string>()
  constructor(private readonly database: DatabaseManager, config: ScannerConfig = {}) {
    const stability = { pollIntervalMs: 200, stableChecks: 3, maxWaitMs: 10_000, assumeStableIfOlderMs: 2000, ...config.stability }
    this.coordinator = new ScanCoordinator(new FileStabilityGuard(stability))
    this.reconciler = new ScanReconciler(new AssetRepository(database), config.motionAssemblyGraceMs ?? 2000)
    this.config = config
    this.extraDirectories=[...(config.extraDirectories??[])]
  }
  private readonly config: ScannerConfig

  async start(): Promise<ScanResult> {
    this.stopping=false
    this.status = 'discovering'; this.installation = await new ScannerDiscovery(this.config).discover()
    if (!this.installation&&!this.config.allowMissingInstallation&&this.extraDirectories.length===0) { this.status = 'error'; throw new Error('Infinity Nikki installation was not found') }
    // Compare physical scope aliases without changing existing asset/resource path identities.
    const active=await Promise.all(this.getScanRoots().map(root=>realpath(root).catch(()=>root)))
    const retired:string[]=[]
    for(const root of this.config.retiredExtraDirectories??[]){
      const physical=await realpath(root).catch(()=>root)
      if(!active.some(scope=>within(physical,scope)||within(scope,physical)))retired.push(root,physical)
    }
    if(retired.length)new AssetRepository(this.database).markMissingByRoots([],retired)
    this.refreshWatcher()
    const result = await this.fullScan()
    this.progress?.stage('scan-watch')
    this.status = 'running'; return result
  }
  async stop(): Promise<void> {
    this.stopping=true
    this.watcher?.stop(); this.watcher = undefined
    await this.refreshing
    await this.draining
    this.status = 'stopped'
  }
  async fullScan(): Promise<ScanResult> {
    await this.refreshMediaRoots()
    if (!this.installation&&!this.config.allowMissingInstallation&&this.extraDirectories.length===0) throw new Error('Infinity Nikki installation was not found')
    // This pass covers events already collected by an active deletion batch.
    if(this.watcherHolds)this.deferredWatchPaths.clear()
    return this.enqueueScan(this.getScanRoots())
  }
  private refreshMediaRoots():Promise<void>{
    return this.refreshing??=this.discoverMediaRoots().finally(()=>{this.refreshing=undefined})
  }
  private async discoverMediaRoots():Promise<void>{
    const discovery=new ScannerDiscovery(this.config)
    this.installation=this.installation?await discovery.refresh(this.installation):await discovery.discover()
    this.refreshWatcher()
  }
  private refreshWatcher(){
    if(this.config.watcher===false||this.stopping)return
    this.watcher??=new ScannerWatcher(this.config.debounceMs??250)
    // Shallow parent handles detect first-time media directories without watching
    // Content/Paks or unrelated game files recursively.
    const parents=this.installation?[this.installation.x6GameRoot,path.join(this.installation.x6GameRoot,'Saved')]:[]
    this.watcher.start(this.getScanRoots(),event=>this.watcherChanged(event.path),parents)
  }
  private watcherChanged(file:string){
    if(this.stopping)return
    if(!this.getScanRoots().some(root=>within(file,root))){
      const relative=this.installation?path.relative(this.installation.x6GameRoot,file).replaceAll('\\','/'):''
      if(!/^(?:Saved(?:\/(?:GamePlayPhotos|Videos?))?|GamePlayPhotos|ScreenShot|Videos?)$/i.test(relative))return
    }
    if(this.watcherHolds){this.deferredWatchPaths.add(file);return}
    void this.rescanPath(file).catch(()=>{})
  }
  async withDeferredWatchEvents(work:()=>Promise<void>):Promise<void>{
    this.watcherHolds++
    try{await work()}finally{
      if(--this.watcherHolds===0){const changed=[...this.deferredWatchPaths];this.deferredWatchPaths.clear();await Promise.allSettled(changed.map(file=>this.rescanPath(file)))}
    }
  }
  async rescanPath(filePath: string): Promise<ScanResult> {
    this.coordinator.invalidate(filePath)
    if (!this.installation) this.installation = await new ScannerDiscovery(this.config).discover()
    const allRoots = this.getScanRoots()
    const sourceRoot = allRoots.find((root) => within(filePath,root))
    if (!sourceRoot) return this.fullScan()
    if(this.extraDirectories.some(item=>within(sourceRoot,item.path)))return this.enqueueScan([sourceRoot,...this.screenRoots()])
    const relative = path.relative(sourceRoot, filePath).split(path.sep)
    const uid = relative.find((part) => /^\d{5,}$/.test(part))
    return this.enqueueScan([uid ? path.join(sourceRoot, uid) : sourceRoot,...this.screenRoots()])
  }
  getExtraDirectoryCount():number{return this.extraDirectories.length}
  getAutomaticRoots():string[]{return [...(this.installation?.photoRoots??[]),...(this.installation?.motionRoots??[]),...(this.installation?.supplementalRoots??[])]}
  private screenRoots():string[]{return this.getScanRoots().filter(root=>/^ScreenShot$/i.test(path.basename(root)))}
  getScanRoots():string[]{
    const roots=[...this.getAutomaticRoots(),...this.extraDirectories.map(item=>item.path)].map(root=>path.resolve(root))
    return roots.filter((root,index)=>!roots.some((parent,other)=>other!==index&&within(root,parent)&&(root.length>parent.length||other<index)))
  }
  async setExtraDirectories(next:ExtraScanRoot[]):Promise<ScanResult>{
    await this.draining
    const removed=this.extraDirectories.filter(old=>!next.some(item=>item.id===old.id))
    const added=next.filter(item=>!this.extraDirectories.some(old=>old.id===item.id&&old.mode===item.mode))
    this.watcher?.stop()
    this.extraDirectories=[...next]
    if(removed.length){
      new AssetRepository(this.database).markMissingByRoots([],removed.map(item=>item.path))
      for(const file of this.nativeImages.keys())if(removed.some(item=>within(file,item.path)))this.nativeImages.delete(file)
      for(const file of this.exportImages.keys())if(removed.some(item=>within(file,item.path)))this.exportImages.delete(file)
    }
    this.refreshWatcher()
    // Adding a small export folder must not rehash an already indexed, potentially huge game album.
    // Watchers stay active during the new pass; their events join the same serialized scan queue.
    return added.length?this.enqueueScan([...added.map(item=>item.path),...(added.some(item=>item.mode==='native')?this.screenRoots():[])]):removed.length?this.enqueueScan([...this.screenRoots(),...this.getAutomaticRoots().filter(root=>removed.some(item=>within(root,item.path)||within(item.path,root)))]):this.fullScan()
  }
  private enqueueScan(roots: string[]): Promise<ScanResult> {
    // There is no queued pass to resolve waiters when a new install has no media directories.
    if (roots.length === 0) return this.runScan([])
    for (const root of roots) {
      const key = path.resolve(root).toLowerCase()
      if ([...this.pendingRoots.keys()].some(parent => key === parent || key.startsWith(parent + path.sep))) continue
      for (const child of this.pendingRoots.keys()) if (child.startsWith(key + path.sep)) this.pendingRoots.delete(child)
      this.pendingRoots.set(key, root)
    }
    const waiting = new Promise<ScanResult>((resolve, reject) => { this.pendingWaiters.push({ resolve, reject }) })
    // One microtask coalesces a burst; new events during a pass form the next pass.
    this.draining ??= Promise.resolve().then(() => this.drainScans())
    return waiting
  }
  private async drainScans(): Promise<void> {
    try {
      while (this.pendingRoots.size) {
        const roots = [...this.pendingRoots.values()], waiters = this.pendingWaiters
        this.pendingRoots.clear(); this.pendingWaiters = []
        try {
          const result = await this.runScan(roots)
          for (const waiter of waiters) waiter.resolve(result)
        } catch (error) { for (const waiter of waiters) waiter.reject(error) }
      }
    } finally { this.draining = undefined; this.config.onSettled?.() }
  }
  private async runScan(roots: string[]): Promise<ScanResult> {
    const progress = this.progress = new ScanProgressTracker(this.config.onProgress)
    progress.stage('scan-files')
    this.status = 'scanning'; const scanId = `scan_${Date.now().toString(36)}`; const all = [] as Awaited<ReturnType<ScanCoordinator['scanRoot']>>[]
    for (const root of roots) {
      const configured=this.extraDirectories.find(item=>within(root,item.path))
      const automaticScreen=!configured&&/^ScreenShot$/i.test(path.basename(root))
      // The synthetic ScreenShot classification is an automatic game root, not
      // a user-approved canonical extra root; its parent may have an alias.
      all.push(await this.coordinator.scanRoot(root, activity => progress.add(activity),configured??(automaticScreen?{id:idFor(root),path:root,mode:'images'}:undefined),!automaticScreen))
    }
    this.status = 'reconciling'; const discovered = all.flatMap((item) => item.resources)
    progress.stage('scan-index')
    // An unplugged drive or unreadable folder is not evidence that its originals were deleted.
    const completedRoots=roots.filter((_root,index)=>all[index]?.errors.length===0)
    for(const file of this.nativeImages.keys())if(completedRoots.some(root=>within(file,root)))this.nativeImages.delete(file)
    for(const resource of discovered)if(resource.imageSha256&&resource.sha256&&isNativePhotoSource(resource.absolutePath))this.nativeImages.set(resource.absolutePath,{
      imageHash:resource.imageSha256,sha256:resource.sha256,
      hasParameters:!!(resource.nativeParamToken&&resource.nativeParamPayload&&resource.nativeParamNuan5Md5)
    })
    for(const file of this.exportImages.keys())if(completedRoots.some(root=>within(file,root)))this.exportImages.delete(file)
    for(const resource of discovered)if(resource.imageSha256&&resource.sha256&&inScreenShot(resource.absolutePath))this.exportImages.set(resource.absolutePath,{path:resource.absolutePath,size:resource.sizeBytes,sha256:resource.sha256,imageHash:resource.imageSha256})
    this.exportsByImage=new Map();for(const file of this.exportImages.values()){const group=this.exportsByImage.get(file.imageHash)??[];group.push({path:file.path,size:file.size,sha256:file.sha256});this.exportsByImage.set(file.imageHash,group)}
    const primary: DiscoveredResource[] = [], exports: DiscoveredResource[] = []
    for (const resource of discovered) (inScreenShot(resource.absolutePath) ? exports : primary).push(resource)
    const reconciled = await this.reconciler.reconcile(primary, completedRoots, () => progress.add({ assetsProcessed: 1 }), {
      resources: exports,
      select: items => {
        if (!items.length) return items
        // Check the current index once native writes and conflict handling have completed.
        const nativeHashes = this.indexedNativeHashes()
        const nativeNames = this.indexedNativeCaptureNames()
        const screenRoot = this.installation && path.join(this.installation.x6GameRoot, 'ScreenShot')
        return items.filter(item => {
          if (item.imageSha256 && nativeHashes.has(item.imageSha256)) return false
          // A ScreenShot export can be re-encoded by the game. The full capture
          // name is a second display-only match within the same installation.
          // Keep exactExportCopies/verifiedExportCopies byte-verified for deletion.
          const name = captureName(item.absolutePath)
          return !screenRoot || !within(item.absolutePath, screenRoot) || item.kind !== 'high_quality'
              || !!item.nativeParamToken || !name || !nativeNames.has(name)
        })
      }
    })
    progress.stage('scan-index')
    const ignored = discovered.filter(item => ['ignored', 'unknown_image', 'binary_companion'].includes(item.kind)).length
    const result: ScanResult = { scanId, roots, filesObserved: all.reduce((sum, item) => sum + item.filesObserved, 0), resourcesAccepted: discovered.length-ignored-reconciled.exportsSuppressed, resourcesIgnored: ignored, errors: [...all.flatMap((item) => item.errors),...(reconciled.pathConflicts?['Some photo index paths conflict; existing records were preserved']:[])], ...reconciled }
    this.lastScan = result
    this.status = 'running'
    return result
  }
  getStatus(): ScannerMetrics {
    return { status: this.status, ...(this.installation ? { installation: this.installation } : {}), ...(this.lastScan ? { lastScan: this.lastScan } : {}) }
  }
}

function within(candidate:string,root:string):boolean{
  const key=path.resolve(candidate).toLowerCase(),parent=path.resolve(root).toLowerCase()
  return key===parent||key.startsWith(parent+path.sep)
}
