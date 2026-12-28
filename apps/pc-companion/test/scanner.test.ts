import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, utimes, writeFile, readFile, rename, symlink, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { AssetRepository, DatabaseManager } from '@nikkisync/database'
import { toPathKey } from '@nikkisync/core'
import { FileStabilityGuard } from '../src/scanner/FileStabilityGuard.js'
import { ResourceClassifier } from '../src/scanner/ResourceClassifier.js'
import { ScannerService } from '../src/scanner/ScannerService.js'
import { ScannerWatcher } from '../src/scanner/ScannerWatcher.js'

test('a legacy path conflict preserves the old record while startup indexes other photos', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'nikkisync-index-conflict-')),game=path.join(root,'InfinityNikki')
  const folder=path.join(game,'X6Game','Saved','GamePlayPhotos','30003','NikkiPhotos_HighQuality')
  await mkdir(folder,{recursive:true});await writeFile(path.join(game,'InfinityNikki.exe'),'')
  const conflict=path.join(folder,'2026_11_02_23_23_37_8697014.jpeg'),other=path.join(folder,'2026_11_02_23_24_37_8697015.jpeg')
  await writeFile(conflict,'current image');await writeFile(other,'another image')
  const database=new DatabaseManager(':memory:');database.initialize(await readFile(path.resolve('packages/database/migrations/0001_initial.sql'),'utf8'));const assets=new AssetRepository(database)
  assets.reconcile({assetId:'legacy-owner',assetType:'photo',uid:'30003',discoveredAt:'2026-01-01T00:00:00Z',metadata:{camera:{exposure:0.8}},resources:[{resourceId:'legacy-resource',assetId:'legacy-owner',role:'source_high_quality',fileName:path.basename(conflict),sourcePath:conflict,pathKey:toPathKey(conflict),mimeType:'image/jpeg',fileExt:'.jpeg',sizeBytes:3,sha256:'a'.repeat(64)}]})
  const scanner=new ScannerService(database,{startingPaths:[game],runningExecutablePaths:[],watcher:false,stability:{pollIntervalMs:0,stableChecks:1,maxWaitMs:1000}})
  try {
    const first=await scanner.start()
    assert.equal(scanner.getStatus().status,'running');assert.equal(first.errors.length,1)
    assert.equal(assets.getById('legacy-owner')?.asset_state,'deleted','ambiguous record is hidden without deleting its metadata')
    assert.equal(JSON.parse(String(assets.getById('legacy-owner')?.metadata_json)).camera.exposure,0.8)
    assert.equal(database.connection.prepare('SELECT asset_id FROM resources WHERE path_key=?').get(toPathKey(conflict))?.asset_id,'legacy-owner')
    assert.ok(database.connection.prepare('SELECT 1 FROM resources WHERE path_key=?').get(toPathKey(other)))
    assert.equal(await readFile(conflict,'utf8'),'current image')
    const again=await scanner.fullScan();assert.equal(again.errors.length,1)
    assert.equal(assets.getById('legacy-owner')?.asset_state,'deleted')
  } finally {await scanner.stop();database.close();await rm(root,{recursive:true,force:true})}
})

test('an exact screenshot copy stays visible until its native photo is ready in the index', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nikkisync-screen-conflict-'))
  const game = path.join(root, 'InfinityNikki')
  const nativeFolder = path.join(game, 'X6Game/Saved/GamePlayPhotos/30003/NikkiPhotos_HighQuality')
  const screenFolder = path.join(game, 'X6Game/ScreenShot')
  const name = '2026_03_08_17_56_20_6410084.jpeg'
  const native = path.join(nativeFolder, name), screenshot = path.join(screenFolder, name)
  const bytes = 'matching image'
  await mkdir(nativeFolder, { recursive: true })
  await mkdir(screenFolder, { recursive: true })
  await writeFile(path.join(game, 'InfinityNikki.exe'), '')
  await writeFile(native, bytes)
  await writeFile(screenshot, bytes)
  const database = new DatabaseManager(':memory:')
  database.initialize(await readFile(path.resolve('packages/database/migrations/0001_initial.sql'), 'utf8'))
  const assets = new AssetRepository(database)
  const scanner = new ScannerService(database, { startingPaths: [game], runningExecutablePaths: [], watcher: false })
  const visible = () => database.connection.prepare(`
    SELECT r.source_path FROM resources r JOIN assets a USING (asset_id)
    WHERE a.asset_state = 'ready' AND r.stable_state = 'stable'
  `).all().map(row => row.source_path)
  try {
    assets.reconcile({
      assetId: 'legacy-owner', assetType: 'photo', uid: '30003', discoveredAt: '2026-01-01T00:00:00Z',
      resources: [{
        resourceId: 'legacy-resource', assetId: 'legacy-owner', role: 'source_high_quality', fileName: name,
        sourcePath: native, pathKey: toPathKey(native), mimeType: 'image/jpeg', fileExt: '.jpeg', sizeBytes: 3, sha256: 'a'.repeat(64)
      }]
    })
    assert.equal((await scanner.start()).errors.length, 1)
    assert.deepEqual(visible(), [screenshot])
    assert.equal(scanner.verifiedExportCopies().size, 0)
    assert.equal((await scanner.rescanPath(screenshot)).errors.length, 0)
    assert.deepEqual(visible(), [screenshot])

    // Simulate a verified repair of the old content identity. A normal rescan can now transfer ownership.
    database.connection.prepare('UPDATE resources SET size_bytes = ?, sha256 = ? WHERE resource_id = ?')
      .run(Buffer.byteLength(bytes), createHash('sha256').update(bytes).digest('hex'), 'legacy-resource')
    assert.equal((await scanner.rescanPath(native)).errors.length, 0)
    assert.deepEqual(visible(), [native])
    assert.equal(scanner.verifiedExportCopies().size, 1)
    assert.deepEqual(visible(), [native])
    assert.equal(await readFile(screenshot, 'utf8'), bytes)
    assert.equal(await readFile(native, 'utf8'), bytes)
  } finally {
    await scanner.stop()
    database.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a re-encoded game screenshot is hidden only by a unique parameterized original', async () => {
  const f = await fixture()
  const screenFolder = path.join(f.game, 'X6Game', 'ScreenShot')
  const name = '2026_12_18_23_10_20_4787141.jpeg'
  const screenshot = path.join(screenFolder, name)
  const original = path.join(f.uid, 'NikkiPhotos_HighQuality', name)
  const secondAccount = path.join(f.photos, '10002', 'NikkiPhotos_HighQuality', name)
  const exportedBytes = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0xd9])
  const originalBytes = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 4, 5, 6, 0xff, 0xd9]),
    Buffer.from('parameter-envelope-data'), Buffer.from([0xff, 0xd9]),
    Buffer.from(Buffer.alloc(32, 7).toString('base64'))
  ])
  await mkdir(screenFolder, { recursive: true })
  await writeFile(screenshot, exportedBytes)
  const database = new DatabaseManager(':memory:'); database.initialize()
  const scanner = new ScannerService(database, { startingPaths: [f.game], runningExecutablePaths: [], watcher: false,
    stability: { pollIntervalMs: 0, stableChecks: 1, maxWaitMs: 1000 } })
  const visible = () => database.connection.prepare(`SELECT r.source_path FROM resources r JOIN assets a USING (asset_id)
    WHERE a.asset_state = 'ready' AND r.stable_state = 'stable' AND r.role = 'source_high_quality'`)
    .all().map(row => String(row.source_path)).sort()
  try {
    await scanner.start()
    assert.deepEqual(visible(), [screenshot])
    await writeFile(original, originalBytes)
    await scanner.rescanPath(original)
    assert.deepEqual(visible(), [original])
    assert.equal(scanner.exactExportCopies(original).length, 0, 'a filename match cannot authorize recycling')
    assert.equal(scanner.verifiedExportCopies().size, 0)
    await scanner.fullScan()
    assert.deepEqual(visible(), [original])
    assert.deepEqual(await readFile(screenshot), exportedBytes)
    await mkdir(path.dirname(secondAccount), { recursive: true })
    await writeFile(secondAccount, 'different photo with the same name')
    await scanner.rescanPath(secondAccount)
    assert.deepEqual(visible(), [original, secondAccount, screenshot].sort())
    await rename(secondAccount, secondAccount + '.held')
    await scanner.rescanPath(secondAccount)
    assert.deepEqual(visible(), [original])
    await rename(original, original + '.held')
    await scanner.rescanPath(original)
    assert.deepEqual(visible(), [screenshot], 'the surviving export returns when the original is gone')
    await writeFile(original, 'no parameter envelope')
    await scanner.rescanPath(original)
    assert.deepEqual(visible(), [original, screenshot].sort())
  } finally { await scanner.stop(); database.close(); await rm(f.root, { recursive: true, force: true }) }
})

test('an installation without photo folders completes an empty scan instead of leaving startup unresolved', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nikkisync-no-photos-'))
  const game = path.join(root, 'InfinityNikki')
  await mkdir(path.join(game, 'X6Game'), { recursive: true })
  await writeFile(path.join(game, 'InfinityNikki.exe'), '')
  const database = new DatabaseManager(':memory:'); database.initialize()
  const scanner = new ScannerService(database, { startingPaths: [game], runningExecutablePaths: [], watcher: false })
  try {
    const result = await Promise.race([scanner.start(), new Promise<undefined>(resolve => setTimeout(resolve, 150))])
    assert.ok(result, 'zero roots must complete even when there are no file watchers to keep the process alive')
    assert.equal(result.filesObserved, 0)
    assert.deepEqual(result.roots, [])
    assert.equal(scanner.getStatus().status, 'running')
  } finally { await scanner.stop(); database.close(); await rm(root, { recursive: true, force: true }) }
})

test('manual rescan discovers native photos and LIVE roots created after an export-only startup',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'nikkisync-late-native-')),game=path.join(root,'InfinityNikki'),x6=path.join(game,'X6Game')
  await mkdir(path.join(x6,'ScreenShot'),{recursive:true});await mkdir(path.join(x6,'Video'),{recursive:true});await writeFile(path.join(game,'InfinityNikki.exe'),'')
  await writeFile(path.join(x6,'Video/Old_cover.jpeg'),'old-cover');await writeFile(path.join(x6,'Video/Old.mp4'),'old-video')
  const database=new DatabaseManager(':memory:');database.initialize()
  const scanner=new ScannerService(database,{startingPaths:[game],runningExecutablePaths:[],watcher:false,stability:{pollIntervalMs:0,stableChecks:1,maxWaitMs:1000}})
  try{
    await scanner.start()
    const uid=path.join(x6,'Saved/GamePlayPhotos/30003')
    await mkdir(path.join(uid,'NikkiPhotos_HighQuality'),{recursive:true});await mkdir(path.join(uid,'Videos/session'),{recursive:true})
    await writeFile(path.join(uid,'NikkiPhotos_HighQuality/New.jpeg'),'new-photo')
    await writeFile(path.join(uid,'Videos/session/New_cover.jpeg'),'new-cover');await writeFile(path.join(uid,'Videos/session/New.mp4'),'new-video')
    const result=await scanner.fullScan()
    assert.deepEqual(result.errors,[])
    assert.equal(database.connection.prepare("SELECT COUNT(*) AS c FROM assets WHERE asset_state='ready'").get()?.c,3,'manual rescan finds new native photo and LIVE while retaining the old export LIVE')
    assert.ok(scanner.getScanRoots().includes(path.join(x6,'Saved/GamePlayPhotos')))
    assert.ok(scanner.getScanRoots().includes(path.join(x6,'Video')),'previously shared export media stays in the watched scope')
    const ids=database.connection.prepare("SELECT asset_id FROM assets WHERE asset_state='ready' ORDER BY asset_id").all()
    await scanner.fullScan()
    assert.deepEqual(database.connection.prepare("SELECT asset_id FROM assets WHERE asset_state='ready' ORDER BY asset_id").all(),ids)
  }finally{await scanner.stop();database.close();await rm(root,{recursive:true,force:true})}
})

test('automatic ScreenShot scan works when the game parent has a filesystem alias',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'nikkisync-screen-alias-'))
  const physical=path.join(root,'physical'),alias=path.join(root,'alias')
  await mkdir(path.join(physical,'Game/X6Game/ScreenShot'),{recursive:true})
  await writeFile(path.join(physical,'Game/InfinityNikki.exe'),'')
  await writeFile(path.join(physical,'Game/X6Game/ScreenShot/collage.jpg'),'collage')
  await symlink(physical,alias,'junction')
  const database=new DatabaseManager(':memory:');database.initialize()
  const scanner=new ScannerService(database,{startingPaths:[path.join(alias,'Game')],runningExecutablePaths:[],watcher:false,stability:{pollIntervalMs:0,stableChecks:1,maxWaitMs:1000}})
  try{
    const result=await scanner.start()
    assert.deepEqual(result.errors,[])
    assert.equal(database.connection.prepare("SELECT COUNT(*) AS c FROM assets WHERE asset_state='ready'").get()?.c,1)
  }finally{await scanner.stop();database.close();await rm(root,{recursive:true,force:true})}
})

test('a configured extra root replaced by a junction remains unavailable',async()=>{
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'nikkisync-extra-retarget-')))
  const chosen=path.join(root,'Chosen'),outside=path.join(root,'Outside'),game=path.join(root,'Game')
  await mkdir(chosen);await mkdir(outside);await mkdir(path.join(game,'X6Game'),{recursive:true})
  await writeFile(path.join(game,'InfinityNikki.exe'),'');await writeFile(path.join(outside,'private.jpg'),'private')
  const database=new DatabaseManager(':memory:');database.initialize()
  const scanner=new ScannerService(database,{startingPaths:[game],runningExecutablePaths:[],extraDirectories:[{id:'chosen',path:chosen,mode:'images'}],watcher:false})
  try{
    await scanner.start()
    await rename(chosen,path.join(root,'Original'))
    await symlink(outside,chosen,'junction')
    const result=await scanner.fullScan()
    assert.deepEqual(result.errors,['Directory unavailable'])
    assert.equal(database.connection.prepare("SELECT COUNT(*) AS c FROM assets WHERE asset_state='ready'").get()?.c,0)
  }finally{await scanner.stop();database.close();await rm(root,{recursive:true,force:true})}
})

test('watching an initially empty installation discovers a new Saved album without restarting',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'nikkisync-watch-new-root-')),game=path.join(root,'InfinityNikki'),x6=path.join(game,'X6Game')
  await mkdir(x6,{recursive:true});await writeFile(path.join(game,'InfinityNikki.exe'),'')
  const database=new DatabaseManager(':memory:');database.initialize()
  const scanner=new ScannerService(database,{startingPaths:[game],runningExecutablePaths:[],debounceMs:10,stability:{pollIntervalMs:0,stableChecks:1,maxWaitMs:1000}})
  try{
    await scanner.start()
    const photo=path.join(x6,'Saved/GamePlayPhotos/30003/NikkiPhotos_HighQuality/First.jpeg')
    await mkdir(path.dirname(photo),{recursive:true});await writeFile(photo,'first-photo')
    const until=Date.now()+1500
    while(Date.now()<until&&!database.connection.prepare("SELECT 1 FROM assets WHERE asset_state='ready'").get())await new Promise(resolve=>setTimeout(resolve,20))
    assert.equal(database.connection.prepare("SELECT COUNT(*) AS c FROM assets WHERE asset_state='ready'").get()?.c,1)
    await scanner['draining']
    const second=path.join(path.dirname(photo),'Second.jpeg');await writeFile(second,'second-photo')
    const secondUntil=Date.now()+1500
    while(Date.now()<secondUntil&&database.connection.prepare("SELECT COUNT(*) AS c FROM assets WHERE asset_state='ready'").get()?.c!==2)await new Promise(resolve=>setTimeout(resolve,20))
    assert.equal(database.connection.prepare("SELECT COUNT(*) AS c FROM assets WHERE asset_state='ready'").get()?.c,2,'the discovered media root remains recursively watched')
  }finally{await scanner.stop();database.close();await rm(root,{recursive:true,force:true})}
})

test('media root refresh retains indexed originals while a previously discovered drive is unavailable',async()=>{
  const f=await fixture(),database=new DatabaseManager(':memory:');database.initialize()
  const scanner=new ScannerService(database,{startingPaths:[f.game],runningExecutablePaths:[],watcher:false,stability:{pollIntervalMs:0,stableChecks:1,maxWaitMs:1000}})
  try{
    await writeFile(path.join(f.uid,'NikkiPhotos_HighQuality/Keep.jpeg'),'keep');await scanner.start()
    await rename(f.photos,f.photos+'-temporarily-offline')
    const result=await scanner.fullScan()
    assert.ok(result.errors.length);assert.ok(scanner.getScanRoots().includes(f.photos))
    assert.equal(database.connection.prepare("SELECT COUNT(*) AS c FROM assets WHERE asset_state='ready'").get()?.c,1)
    await rename(f.photos+'-temporarily-offline',f.photos)
    assert.equal((await scanner.fullScan()).assetsCreated,0)
  }finally{await scanner.stop();database.close();await rm(f.root,{recursive:true,force:true})}
})

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nikkisync-scanner-'))
  const game = path.join(root, 'InfinityNikki'); const photos = path.join(game, 'X6Game', 'Saved', 'GamePlayPhotos'); const uid = path.join(photos, '10001')
  await mkdir(path.join(game, 'X6Game'), { recursive: true }); await writeFile(path.join(game, 'InfinityNikki.exe'), '')
  await mkdir(path.join(uid, 'NikkiPhotos_HighQuality'), { recursive: true }); await mkdir(path.join(uid, 'NikkiPhotos_LowQuality'), { recursive: true }); await mkdir(path.join(uid, 'Videos'), { recursive: true })
  return { root, game, photos, uid }
}

test('classifier separates HQ/LQ, motion bundle, binary and pending files', async () => {
  const f = await fixture(); const classifier = new ResourceClassifier()
  const hq = await classifier.classify(path.join(f.uid, 'NikkiPhotos_HighQuality', 'A.jpg'), f.photos).catch(() => undefined)
  assert.equal(hq, undefined) // file does not exist: classifier never invents resources
  await writeFile(path.join(f.uid, 'NikkiPhotos_HighQuality', 'A.jpg'), 'hq')
  await writeFile(path.join(f.uid, 'NikkiPhotos_LowQuality', 'A.jpg'), 'lq')
  await writeFile(path.join(f.uid, 'Videos', 'C_cover.jpeg'), 'cover')
  await writeFile(path.join(f.uid, 'Videos', 'C.mp4'), 'video')
  await writeFile(path.join(f.uid, 'DIY.bin'), 'binary')
  assert.equal((await classifier.classify(path.join(f.uid, 'NikkiPhotos_HighQuality', 'A.jpg'), f.photos)).kind, 'high_quality')
  assert.equal((await classifier.classify(path.join(f.uid, 'NikkiPhotos_LowQuality', 'A.jpg'), f.photos)).kind, 'low_quality')
  assert.equal((await classifier.classify(path.join(f.uid, 'Videos', 'C_cover.jpeg'), f.photos)).kind, 'motion_cover')
  assert.equal((await classifier.classify(path.join(f.uid, 'Videos', 'C.mp4'), f.photos)).kind, 'motion_video')
  assert.equal((await classifier.classify(path.join(f.uid, 'DIY.bin'), f.photos)).kind, 'binary_companion')
  await rm(f.root, { recursive: true, force: true })
})

test('a rescan removes an indexed PendingUp copy while keeping the original and the source files', async () => {
  const f = await fixture()
  const pending = path.join(f.uid, 'PendingUp.jpeg')
  const original = path.join(f.uid, 'NikkiPhotos_HighQuality', 'PendingUploadExample.jpeg')
  const database = new DatabaseManager()
  database.initialize()
  const scanner = new ScannerService(database, { startingPaths: [f.game], runningExecutablePaths: [], watcher: false, stability: { pollIntervalMs: 0, stableChecks: 1, maxWaitMs: 1000 } })
  try {
    await writeFile(pending, 'upload copy')
    await writeFile(original, 'original')
    const classifier = scanner['coordinator']['classifier']
    const classifyPath = classifier.classifyPath.bind(classifier)
    classifier.classifyPath = (file, extra) => file === pending ? 'high_quality' : classifyPath(file, extra)
    assert.equal((await scanner.start()).assetsCreated, 2)
    classifier.classifyPath = classifyPath

    const extra = { id: 'folder', path: f.uid, mode: 'images' as const }
    assert.equal(classifyPath(path.join(f.uid, 'PENDINGUP.JPG'), extra), 'ignored')
    assert.equal(classifyPath(path.join(f.uid, 'PendingUp', 'clip.mp4'), extra), 'ignored')
    assert.equal((await scanner.fullScan()).assetsDeleted, 1)
    const state = database.connection.prepare('SELECT asset_state FROM assets JOIN resources USING (asset_id) WHERE file_name = ?')
    assert.equal(state.get('PendingUp.jpeg')?.asset_state, 'deleted')
    assert.equal(state.get('PendingUploadExample.jpeg')?.asset_state, 'ready')
    assert.equal(await readFile(pending, 'utf8'), 'upload copy')
  } finally {
    await scanner.stop()
    database.close()
    await rm(f.root, { recursive: true, force: true })
  }
})

test('a burst of scans shares one pass and never scans the library concurrently', async () => {
  const f = await fixture(), database = new DatabaseManager(); database.initialize()
  const scanner = new ScannerService(database, { startingPaths: [f.game], runningExecutablePaths: [], watcher: false, stability: { pollIntervalMs: 0, stableChecks: 1, maxWaitMs: 1000 } })
  try {
    await scanner.start()
    await writeFile(path.join(f.uid, 'NikkiPhotos_HighQuality', 'Burst.jpg'), 'photo')
    const coordinator = scanner['coordinator'], original = coordinator.scanRoot.bind(coordinator)
    let active = 0, maximum = 0, passes = 0
    coordinator.scanRoot = async root => {
      passes++; active++; maximum = Math.max(maximum, active)
      try { await new Promise(resolve => setTimeout(resolve, 10)); return await original(root) }
      finally { active-- }
    }
    await Promise.all(Array.from({ length: 20 }, () => scanner.fullScan()))
    assert.equal(maximum, 1, 'burst notifications cannot multiply scanner working memory')
    assert.equal(passes, 1, 'the same pending root is scanned once')
    assert.equal(database.connection.prepare("SELECT COUNT(*) AS c FROM assets WHERE asset_state='ready'").get()?.c, 1)
  } finally { await scanner.stop(); database.close(); await rm(f.root, { recursive: true, force: true }) }
})

test('stop drains an active scan so it cannot write to a closed database', async () => {
  const f = await fixture(), database = new DatabaseManager(); database.initialize()
  const scanner = new ScannerService(database, { startingPaths: [f.game], runningExecutablePaths: [], watcher: false })
  try {
    await scanner.start()
    let finish!: () => void, entered!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve })
    const coordinator = scanner['coordinator'], original = coordinator.scanRoot.bind(coordinator)
    coordinator.scanRoot = async root => { entered(); await new Promise<void>(resolve => { finish = resolve }); return original(root) }
    const scanning = scanner.fullScan(); await ready
    let stopped = false
    const stopping = scanner.stop().then(() => { stopped = true })
    await Promise.resolve(); assert.equal(stopped, false)
    finish(); await Promise.all([scanning, stopping])
    assert.equal(scanner.getStatus().status, 'stopped')
  } finally { await scanner.stop(); database.close(); await rm(f.root, { recursive: true, force: true }) }
})

test('classifier extracts Infinity Nikki payload envelope and trailing token', async () => {
  const f = await fixture(); const classifier = new ResourceClassifier()
  const target = path.join(f.uid, 'NikkiPhotos_HighQuality', 'Params.jpeg')
  const payload = Buffer.from('parameter-envelope-data').toString('base64')
  const token = Buffer.alloc(32, 7).toString('base64')
  await writeFile(target, Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    Buffer.from(payload, 'ascii'),
    Buffer.from([0xff, 0xd9]),
    Buffer.from(token, 'ascii')
  ]))
  const resource = await classifier.classify(target, f.photos)
  assert.equal(resource.nativeParamPayload, payload)
  assert.equal(resource.nativeParamToken, token)
  await rm(f.root, { recursive: true, force: true })
})

test('small photo parameters use a small tail buffer and large envelopes remain lossless', async () => {
  const f = await fixture(), classifier = new ResourceClassifier()
  const target = path.join(f.uid, 'NikkiPhotos_HighQuality', 'Bounded.jpeg')
  const photo = Buffer.alloc(2 * 1024 * 1024, 1), token = Buffer.alloc(32, 7).toString('base64')
  const envelope = (payload: string) => Buffer.concat([photo, Buffer.from([0xff, 0xd9]), Buffer.from(payload), Buffer.from([0xff, 0xd9]), Buffer.from(token)])
  const originalAlloc = Buffer.alloc; let largestAllocation = 0
  try {
    await writeFile(target, envelope('small-parameter-payload'))
    Buffer.alloc = ((size: number, ...args: any[]) => { largestAllocation = Math.max(largestAllocation, size); return (originalAlloc as any)(size, ...args) }) as typeof Buffer.alloc
    const small = await classifier.classify(target, f.photos)
    Buffer.alloc = originalAlloc
    assert.equal(small.nativeParamPayload, 'small-parameter-payload')
    assert.ok(largestAllocation <= 64 * 1024, 'small parameters must not allocate a 2 MiB tail window')
    const large = Buffer.alloc(160 * 1024, 65).toString('ascii')
    await writeFile(target, envelope(large))
    const restored = await classifier.classify(target, f.photos)
    assert.equal(restored.nativeParamPayload, large)
    assert.equal(restored.nativeParamToken, token)
    assert.equal(restored.nativeParamNuan5Md5, createHash('md5').update(Buffer.concat([photo, Buffer.from([0xff, 0xd9]), Buffer.from(large)])).digest('hex'))
  } finally { Buffer.alloc = originalAlloc; await rm(f.root, { recursive: true, force: true }) }
})

test('classifier derives NUAN5 MD5 from local JPEG bytes before the final EOI', async () => {
  const f = await fixture(); const classifier = new ResourceClassifier()
  const target = path.join(f.uid, 'NikkiPhotos_HighQuality', 'Nuan5.jpeg')
  const payload = Buffer.from('parameter-envelope-data').toString('base64')
  const token = Buffer.alloc(32, 9).toString('base64')
  const prefix = Buffer.from([0xff, 0xd8, 0x12, 0x34, 0xff, 0xd9])
  await writeFile(target, Buffer.concat([prefix, Buffer.from(payload, 'ascii'), Buffer.from([0xff, 0xd9]), Buffer.from(token, 'ascii')]))
  const resource = await classifier.classify(target, f.photos)
  assert.equal(resource.nativeParamNuan5Md5, createHash('md5').update(Buffer.concat([prefix, Buffer.from(payload, 'ascii')])).digest('hex'))
  await rm(f.root, { recursive: true, force: true })
})

test('classifier extracts the 2.9 trailer token and payload before the versioned suffix', async () => {
  const f = await fixture(); const classifier = new ResourceClassifier()
  const target = path.join(f.uid, 'NikkiPhotos_HighQuality', 'Nuan5-v29.jpeg')
  const payload = Buffer.from('parameter-envelope-data-v29').toString('base64')
  const token = Buffer.alloc(32, 11).toString('base64')
  const prefix = Buffer.from([0xff, 0xd8, 0x12, 0x34, 0xff, 0xd9])
  const suffix = Buffer.from('[V2]0000038', 'ascii')
  const hashWindow = Buffer.concat([prefix, Buffer.from(payload, 'ascii')]).subarray(-38)
  await writeFile(target, Buffer.concat([
    prefix, Buffer.from(payload, 'ascii'), Buffer.from([0xff, 0xd9]), Buffer.from(token, 'ascii'), suffix
  ]))
  const resource = await classifier.classify(target, f.photos)
  assert.equal(resource.nativeParamPayload, payload)
  assert.equal(resource.nativeParamToken, token)
  assert.equal(resource.nativeParamNuan5Md5, createHash('md5').update(hashWindow).digest('hex'))
  await rm(f.root, { recursive: true, force: true })
})

test('native trailers accept bounded variable V2 lengths and whitespace without changing the hashed bytes', async () => {
 const f=await fixture(),classifier=new ResourceClassifier(),target=path.join(f.uid,'NikkiPhotos_HighQuality','Flexible.jpeg')
 const prefix=Buffer.from([255,216,255,217]),payload=Buffer.from('payload').toString('base64'),token=Buffer.alloc(32,7).toString('base64')
 const hashed=Buffer.concat([prefix,Buffer.from(' \r\n'+payload+'\t')])
 try{
  for(const digits of ['12','000012','0000012','00000012']){
   await writeFile(target,Buffer.concat([hashed,Buffer.from([255,217]),Buffer.from(' \r\n'+token+'[V2]'+digits+'\r\n')]))
   const result=await classifier.classify(target,f.photos)
   assert.equal(result.nativeParamToken,token);assert.equal(result.nativeParamPayload,payload)
   assert.equal(result.nativeParamNuan5Md5,createHash('md5').update(hashed.subarray(-12)).digest('hex'))
  }
  for(const suffix of ['[V2]0','[V2]99999999999999999999','[V2]999999','[V2]12junk']){
   await writeFile(target,Buffer.concat([hashed,Buffer.from([255,217]),Buffer.from(token+suffix)]))
   assert.equal((await classifier.classify(target,f.photos)).nativeParamNuan5Md5,undefined)
  }
 }finally{await rm(f.root,{recursive:true,force:true})}
})

test('nested migrated native sessions resolve UID from GamePlayPhotos rather than an outer backup date',async()=>{
 const f=await fixture(),classifier=new ResourceClassifier(),root=path.join(f.root,'20261028/GamePlayPhotos/30003/Videos/session')
 try{await mkdir(root,{recursive:true});const file=path.join(root,'Live_cover.jpeg');await writeFile(file,'cover')
  const result=await classifier.classify(file,root,undefined,{id:'moved',path:root,mode:'native'})
  assert.equal(result.uid,'30003')
 }finally{await rm(f.root,{recursive:true,force:true})}
})

test('scanner persists the local NUAN5 MD5 without persisting source bytes', async () => {
  const f = await fixture()
  const target = path.join(f.uid, 'NikkiPhotos_HighQuality', 'Persisted.jpeg')
  const payload = Buffer.from('parameter-envelope-data').toString('base64')
  const token = Buffer.alloc(32, 3).toString('base64')
  const prefix = Buffer.from([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9])
  await writeFile(target, Buffer.concat([prefix, Buffer.from(payload, 'ascii'), Buffer.from([0xff, 0xd9]), Buffer.from(token, 'ascii')]))
  const database = new DatabaseManager(':memory:'); database.initialize()
  const scanner = new ScannerService(database, { startingPaths: [f.game], runningExecutablePaths: [], watcher: false, stability: { pollIntervalMs: 0, stableChecks: 1, maxWaitMs: 1000 } })
  await scanner.start()
  const row = database.connection.prepare('SELECT metadata_json FROM assets WHERE uid = ?').get('10001') as { metadata_json: string }
  const raw = JSON.parse(row.metadata_json).raw as Record<string, unknown>
  assert.equal(raw.nativeParamNuan5Md5, createHash('md5').update(Buffer.concat([prefix, Buffer.from(payload, 'ascii')])).digest('hex'))
  assert.equal('nativeParamSourceBytes' in raw, false)
  database.close(); await rm(f.root, { recursive: true, force: true })
})

test('scanner stores source photo mtime as capturedAt for chronological gallery order', async () => {
  const f = await fixture()
  const target = path.join(f.uid, 'NikkiPhotos_HighQuality', 'Chronological.jpg')
  await writeFile(target, 'photo')
  const captured = new Date('2026-08-30T12:34:56.000Z')
  await utimes(target, captured, captured)

  const database = new DatabaseManager(':memory:'); database.initialize()
  const scanner = new ScannerService(database, { startingPaths: [f.game], runningExecutablePaths: [], watcher: false, stability: { pollIntervalMs: 0, stableChecks: 1, maxWaitMs: 1000 } })
  await scanner.start()
  const row = database.connection.prepare('SELECT captured_at, discovered_at FROM assets').get() as { captured_at: string | null; discovered_at: string }
  assert.equal(row.captured_at, captured.toISOString())
  assert.notEqual(row.captured_at, row.discovered_at)
  await scanner.stop(); database.close(); await rm(f.root, { recursive: true, force: true })
})

test('native game photo filenames retain capture time across file copying and rescan', async () => {
  const f = await fixture()
  const target = path.join(f.uid, 'NikkiPhotos_HighQuality', '2026_09_18_17_54_57_3499251.jpeg')
  await writeFile(target, 'photo')
  const copied = new Date(2026, 9, 15, 23, 16, 52)
  await utimes(target, copied, copied)
  const database = new DatabaseManager(':memory:'); database.initialize()
  const scanner = new ScannerService(database, { startingPaths: [f.game], runningExecutablePaths: [], watcher: false, stability: { pollIntervalMs: 0, stableChecks: 1, maxWaitMs: 1000 } })
  try {
    await scanner.start()
    const expected = new Date(2026, 8, 18, 17, 54, 57).toISOString()
    assert.equal(database.connection.prepare('SELECT captured_at FROM assets').get()?.captured_at, expected)
    // Simulate the timestamp previously indexed by an older version.
    database.connection.prepare('UPDATE assets SET captured_at=?').run(copied.toISOString())
    await scanner.fullScan()
    assert.equal(database.connection.prepare('SELECT captured_at FROM assets').get()?.captured_at, expected)
  } finally { await scanner.stop(); database.close(); await rm(f.root, { recursive: true, force: true }) }
})

test('cloud photos do not infer capture dates and rescan clears old download dates',async()=>{
  const f=await fixture(),database=new DatabaseManager(':memory:');database.initialize()
  const cloud=path.join(f.uid,'CloudPhotos');await mkdir(cloud)
  await writeFile(path.join(cloud,'2026_09_18_17_54_57_3499251.jpeg'),'cloud')
  const scanner=new ScannerService(database,{startingPaths:[f.game],runningExecutablePaths:[],watcher:false,stability:{pollIntervalMs:0,stableChecks:1,maxWaitMs:1000}})
  try{
    await scanner.start()
    assert.equal(database.connection.prepare('SELECT captured_at FROM assets').get()?.captured_at,null)
    database.connection.prepare('UPDATE assets SET captured_at=?').run('2026-10-30T00:00:00Z')
    const before=database.connection.prepare('SELECT revision FROM assets').get()?.revision as number
    await scanner.fullScan()
    assert.equal(database.connection.prepare('SELECT captured_at FROM assets').get()?.captured_at,null)
    assert.ok((database.connection.prepare('SELECT revision FROM assets').get()?.revision as number)>before,'phone receives a revision to discard the old inferred group')
  }finally{await scanner.stop();database.close();await rm(f.root,{recursive:true,force:true})}
})

test('file stability guard waits for stable readable content', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nikkisync-stable-')); const target = path.join(dir, 'x.jpg')
  await writeFile(target, 'a')
  const guard = new FileStabilityGuard({ pollIntervalMs: 1, stableChecks: 2, maxWaitMs: 1000 })
  const info = await guard.waitForStable(target); assert.equal(info.size, 1)
  await rm(dir, { recursive: true, force: true })
})

test('scanner cold scan is idempotent and deletion is journaled', async () => {
  const f = await fixture(); const hqDir = path.join(f.uid, 'NikkiPhotos_HighQuality'); const lqDir = path.join(f.uid, 'NikkiPhotos_LowQuality'); const videoDir = path.join(f.uid, 'Videos')
  await writeFile(path.join(hqDir, 'A.jpg'), 'hq-a'); await writeFile(path.join(lqDir, 'A.jpg'), 'lq-a'); await writeFile(path.join(hqDir, 'B.jpg'), 'hq-b'); await writeFile(path.join(videoDir, 'C_cover.jpeg'), 'cover'); await writeFile(path.join(videoDir, 'C.mp4'), 'video'); await writeFile(path.join(f.uid, 'DIY.bin'), 'ignore')
  const database = new DatabaseManager(); database.initialize()
  const scanner = new ScannerService(database, { startingPaths: [f.game], runningExecutablePaths: [], watcher: false, stability: { pollIntervalMs: 0, stableChecks: 1, maxWaitMs: 1000 } })
  const first = await scanner.start(); assert.equal(first.assetsCreated, 3); assert.equal(first.resourcesAccepted, 5); assert.equal(first.resourcesIgnored, 1)
  const second = await scanner.fullScan(); assert.equal(second.assetsCreated, 0); assert.equal(second.assetsUpdated, 0); assert.equal(second.journalRevisions.length, 0)
  await rm(path.join(hqDir, 'B.jpg'))
  const third = await scanner.fullScan(); assert.equal(third.assetsDeleted, 1); assert.equal(database.connection.prepare("SELECT COUNT(*) AS c FROM assets WHERE asset_state='deleted'").get()?.c, 1)
  await scanner.stop(); database.close(); await rm(f.root, { recursive: true, force: true })
})

test('watcher debounces duplicate events by canonical path', async () => {
  const watcher = new ScannerWatcher(5); const seen: string[] = []
  watcher.start([], (event) => seen.push(event.path)); const p = path.join(os.tmpdir(), 'nikkisync-duplicate.jpg')
  watcher.push({ type: 'change', path: p }); watcher.push({ type: 'change', path: p }); await new Promise((resolve) => setTimeout(resolve, 20)); watcher.stop()
  assert.equal(seen.length, 1)
})

test('an unavailable watch handle does not crash the service and can be reopened',async()=>{
  const f=await fixture(),watcher=new ScannerWatcher(5)
  try{
    watcher.start([f.photos],()=>{})
    const handle=watcher['watchers'][0];assert.ok(handle)
    assert.doesNotThrow(()=>handle.emit('error',Object.assign(new Error('watch directory unavailable'),{code:'EPERM'})))
    watcher.start([f.photos],()=>{})
    assert.ok(watcher['watchers'][0]);assert.notEqual(watcher['watchers'][0],handle)
  }finally{watcher.stop();await rm(f.root,{recursive:true,force:true})}
})

test('stopping a multi-root watcher closes every directory handle', async () => {
  const f = await fixture(), watcher = new ScannerWatcher(5)
  const handles = () => (process as unknown as { _getActiveHandles(): object[] })._getActiveHandles()
  const originalHandles = new Set(handles())
  try {
    watcher.start([path.join(f.uid, 'NikkiPhotos_HighQuality'), path.join(f.uid, 'Videos')], () => {})
    watcher.stop()
    await new Promise(resolve => setTimeout(resolve, 20))
    const leaked = handles().filter(handle => !originalHandles.has(handle) && handle.constructor.name === 'FSWatcher')
    // Close any old-implementation leak so RED does not hang the test runner.
    for (const handle of leaked) (handle as { close(): void }).close()
    assert.equal(leaked.length, 0)
  } finally { watcher.stop(); await rm(f.root, { recursive: true, force: true }) }
})

test('arrival order and UID isolation keep deterministic asset identity', async () => {
  const f = await fixture(); const hq = path.join(f.uid, 'NikkiPhotos_HighQuality', 'Same.jpg'); const lq = path.join(f.uid, 'NikkiPhotos_LowQuality', 'Same.jpg'); const cover = path.join(f.uid, 'Videos', 'Live_cover.jpeg'); const video = path.join(f.uid, 'Videos', 'Live.mp4')
  const otherUid = path.join(f.photos, '20002', 'NikkiPhotos_HighQuality'); await mkdir(otherUid, { recursive: true })
  await writeFile(lq, 'lq'); await writeFile(path.join(otherUid, 'Same.jpg'), 'other')
  const database = new DatabaseManager(); database.initialize(); const scanner = new ScannerService(database, { startingPaths: [f.game], runningExecutablePaths: [], watcher: false, stability: { pollIntervalMs: 0, stableChecks: 1, maxWaitMs: 1000 } })
  assert.equal((await scanner.start()).assetsCreated, 1)
  await writeFile(hq, 'hq'); await writeFile(video, 'video'); assert.equal((await scanner.fullScan()).assetsCreated, 1)
  await writeFile(cover, 'cover'); const final = await scanner.fullScan(); assert.equal(final.assetsCreated, 1)
  assert.equal(database.connection.prepare('SELECT COUNT(*) AS c FROM assets').get()?.c, 3)
  const ids = (database.connection.prepare('SELECT asset_id FROM assets ORDER BY asset_id').all() as Array<{ asset_id: string }>).map((row) => row.asset_id)
  assert.equal(new Set(ids).size, 3); await scanner.stop(); database.close(); await rm(f.root, { recursive: true, force: true })
})
// Keep explicit-folder regressions in the default npm test scanner suite.
test('an orphan LIVE cover sharing date tokens cannot borrow another photo video or prevent first startup', async () => {
  const f=await fixture(),folder=path.join(f.uid,'Videos')
  const orphan=path.join(folder,'2026_09_18_22_01_10_100000_cover.jpeg')
  const cover=path.join(folder,'2026_09_18_22_01_10_200000_cover.jpeg')
  const video=path.join(folder,'2026_09_18_22_01_10_200000.mp4')
  const db=new DatabaseManager();db.initialize()
  const scanner=new ScannerService(db,{startingPaths:[f.game],runningExecutablePaths:[],watcher:false,stability:{pollIntervalMs:0,stableChecks:1,maxWaitMs:1000}})
  try {
    await writeFile(orphan,'orphan');await writeFile(cover,'correct cover');await writeFile(video,'correct video')
    const scan=await scanner.start()
    assert.equal(scan.assetsCreated,1)
    assert.deepEqual(scan.pendingPaths,[orphan])
    const rows=db.connection.prepare('SELECT role,source_path FROM resources ORDER BY role').all()
    assert.equal(rows.length,2)
    assert.equal(rows.find(row=>row.role==='source_primary')?.source_path,cover)
    assert.equal(rows.find(row=>row.role==='source_motion')?.source_path,video)
    assert.equal((await scanner.fullScan()).assetsUpdated,0)
  } finally {await scanner.stop();db.close();await rm(f.root,{recursive:true,force:true})}
})

test('LIVE pairing refuses a video in another folder and ambiguous duplicate covers',async()=>{
  const f=await fixture(),folder=path.join(f.uid,'Videos'),other=path.join(folder,'Archive')
  const db=new DatabaseManager();db.initialize()
  const scanner=new ScannerService(db,{startingPaths:[f.game],runningExecutablePaths:[],watcher:false,stability:{pollIntervalMs:0,stableChecks:1,maxWaitMs:1000}})
  try{
    await mkdir(other);await writeFile(path.join(folder,'Other_cover.jpeg'),'cover');await writeFile(path.join(other,'Other.mp4'),'video')
    await writeFile(path.join(folder,'Duplicate_cover.jpeg'),'one');await writeFile(path.join(folder,'Duplicate_cover.jpg'),'two');await writeFile(path.join(folder,'Duplicate.mp4'),'video')
    await writeFile(path.join(folder,'Good_cover.jpeg'),'cover');await writeFile(path.join(folder,'Good.mp4'),'good')
    const scan=await scanner.start();assert.equal(scan.assetsCreated,1);assert.equal(scan.pendingPaths.length,3)
    assert.equal(db.connection.prepare("SELECT source_path FROM resources WHERE role='source_motion'").get()?.source_path,path.join(folder,'Good.mp4'))
  }finally{await scanner.stop();db.close();await rm(f.root,{recursive:true,force:true})}
})

test('retry after an old wrong LIVE association repairs only its obsolete index ownership and preserves user data',async()=>{
  const f=await fixture(),folder=path.join(f.uid,'Videos')
  const orphan=path.join(folder,'2026_09_18_22_01_10_100000_cover.jpeg')
  const cover=path.join(folder,'2026_09_18_22_01_10_200000_cover.jpeg')
  const video=path.join(folder,'2026_09_18_22_01_10_200000.mp4')
  const db=new DatabaseManager();db.initialize()
  const scanner=new ScannerService(db,{startingPaths:[f.game],runningExecutablePaths:[],watcher:false,stability:{pollIntervalMs:0,stableChecks:1,maxWaitMs:1000}})
  try{
    await writeFile(orphan,'orphan');await writeFile(cover,'correct cover');await writeFile(video,'correct video')
    const repo=new AssetRepository(db),now=new Date().toISOString()
    repo.reconcile({assetId:'legacy-wrong-live',assetType:'motion_photo',uid:'10001',discoveredAt:now,metadata:{userNotes:'preserve original record'},resources:[
      {resourceId:'legacy-cover',assetId:'legacy-wrong-live',role:'source_primary',fileName:path.basename(orphan),sourcePath:orphan,pathKey:toPathKey(orphan),mimeType:'image/jpeg',fileExt:'.jpeg',sizeBytes:6,sha256:createHash('sha256').update('orphan').digest('hex')},
      {resourceId:'legacy-video',assetId:'legacy-wrong-live',role:'source_motion',fileName:path.basename(video),sourcePath:video,pathKey:toPathKey(video),mimeType:'video/mp4',fileExt:'.mp4',sizeBytes:13,sha256:createHash('sha256').update('correct video').digest('hex')}
    ],candidates:[{stillResourceId:'legacy-cover',motionResourceId:'legacy-video',score:60,confidence:0.3,reasons:['old fuzzy match'],status:'accepted'}]})
    db.connection.prepare('INSERT INTO app_settings (key,value_json,updated_at) VALUES (?,?,?)').run('test-retention','"keep"',now)
    const scan=await scanner.start()
    assert.deepEqual(scan.pendingPaths,[orphan])
    const active=db.connection.prepare("SELECT asset_id FROM assets WHERE asset_state='ready'").all()
    assert.equal(active.length,1)
    const owner=db.connection.prepare('SELECT asset_id FROM resources WHERE path_key=?').get(toPathKey(video))
    assert.equal(owner?.asset_id,active[0]?.asset_id)
    assert.equal(repo.getById('legacy-wrong-live')?.asset_state,'deleted')
    assert.match(String(repo.getById('legacy-wrong-live')?.metadata_json),/preserve original record/)
    assert.equal(db.connection.prepare('SELECT value_json FROM app_settings WHERE key=?').get('test-retention')?.value_json,'"keep"')
    assert.equal(db.connection.prepare('SELECT COUNT(*) AS c FROM resolver_candidates WHERE motion_resource_id=?').get('legacy-video')?.c,0)
    assert.equal(await readFile(video,'utf8'),'correct video');assert.equal(await readFile(orphan,'utf8'),'orphan')
    assert.equal((await scanner.fullScan()).journalRevisions.length,0)
    assert.equal(db.connection.prepare('PRAGMA foreign_key_check').all().length,0)
  }finally{await scanner.stop();db.close();await rm(f.root,{recursive:true,force:true})}
})

import './extra-scan-directories.test.js'
import './organizer.test.js'
