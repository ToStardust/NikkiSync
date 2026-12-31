import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readFile,rename,rm,realpath,link} from 'node:fs/promises'
import {randomUUID,generateKeyPairSync,createHash,sign} from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import {DatabaseManager,AssetRepository,ResourceRepository} from '@nikkisync/database'
import {mediaFingerprint} from '../src/server/MediaFingerprint.js'
import {ScannerService} from '../src/scanner/ScannerService.js'
import {DeletionQueue,type DeleteIntent} from '../src/organizer/DeletionQueue.js'
import {createDesktopControlServer} from '../src/desktop/DesktopControlServer.js'
import {DesktopStatusService} from '../src/desktop/DesktopStatusService.js'
import {LocalSyncServer} from '../src/server/LocalSyncServer.js'
import {PairingService} from '../src/server/PairingService.js'

// Standalone Bun loads the packaged SQL beside its executable. Tests use the
// same source schema without changing the runtime or requiring a release build.
const fixtureSchema=process.versions.bun?await readFile(path.resolve('packages/database/migrations/0001_initial.sql'),'utf8'):undefined

async function sync(queue:DeletionQueue,device:string,intents:DeleteIntent[]){await queue.sync(device,intents);await queue.idle();return queue.list(device)}
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>resolve=done);return {promise,resolve}}
async function twoPhotos(f:Awaited<ReturnType<typeof fixture>>){
 const file=path.join(f.hq,'second.jpeg');await writeFile(file,Buffer.from([255,216,255,218,0,2,4,5,6,255,217]));await f.scanner.fullScan()
 const asset=f.db.connection.prepare('SELECT a.asset_id,a.revision FROM assets a JOIN resources r ON a.asset_id=r.asset_id WHERE r.source_path=?').get(file)
 const first=f.db.connection.prepare('SELECT revision FROM assets WHERE asset_id=?').get(f.intent.assetId)
 return [{...f.intent,revision:Number(first.revision)},{id:randomUUID(),assetId:String(asset.asset_id),revision:Number(asset.revision)}]
}

async function fixture(){
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'momo-organizer-'))),game=path.join(root,'InfinityNikki'),hq=path.join(game,'X6Game/Saved/GamePlayPhotos/12345/NikkiPhotos_HighQuality'),screen=path.join(game,'X6Game/ScreenShot')
 await mkdir(hq,{recursive:true});await mkdir(screen,{recursive:true});await writeFile(path.join(game,'InfinityNikki.exe'),'')
 const jpeg=Buffer.from([255,216,255,218,0,2,1,2,3,255,217]),source=path.join(hq,'photo.jpeg'),copy=path.join(screen,'photo.jpeg')
 await writeFile(source,Buffer.concat([jpeg,Buffer.from('native parameters')]));await writeFile(copy,jpeg);await writeFile(path.join(screen,'other.jpeg'),'different image');await writeFile(path.join(hq,'photo.bin'),'unrecognized companion retained')
 const db=new DatabaseManager();db.initialize(fixtureSchema);const scanner=new ScannerService(db,{startingPaths:[game],runningExecutablePaths:[],watcher:false,stability:{pollIntervalMs:0,stableChecks:1,maxWaitMs:1000}});await scanner.start()
 const asset=db.connection.prepare("SELECT a.* FROM assets a JOIN resources r ON a.asset_id=r.asset_id WHERE r.source_path=?").get(source)
 let now=100000;const moved:string[]=[];const recycle=async(file:{path:string})=>{moved.push(file.path);await rename(file.path,file.path+'.recycled')}
 const queue=new DeletionQueue(db,()=>scanner.getScanRoots(),()=>scanner.fullScan(),recycle,()=>now)
 const intent={id:randomUUID(),assetId:String(asset.asset_id),revision:Number(asset.revision)}
 return {root,source,copy,hq,screen,db,scanner,queue,intent,moved,advance:()=>now+=90000,close:async()=>{await queue.stop();await scanner.stop();db.close();await rm(root,{recursive:true,force:true})}}
}
test('a signed 500-photo modern confirmation fits the transport without splitting the authorization batch',async()=>{
 const f=await fixture(),queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},undefined,()=>Date.now(),undefined,{
  exportsFor:()=>[],recycleMany:async files=>files.map(file=>({path:file.path,recycled:false,reason:'generated_test_only'}))
 })
 const mobile=new LocalSyncServer(f.db,{host:'127.0.0.1',port:0,mdns:false,deletions:queue})
 try{
  const address=await mobile.start(),pair=new PairingService(f.db),keys=generateKeyPairSync('ed25519')
  const qr=pair.createQrPayload({host:'127.0.0.1',port:address.port,tlsFingerprintSha256:'00'.repeat(32)})
  pair.pair({pairingToken:qr.pairingToken,device:{deviceId:'phone',deviceName:'test',platform:'android',appVersion:'test',publicKey:keys.publicKey.export({format:'pem',type:'spki'}).toString()}},'PC')
  const route='/v1/organizer/sync'
  const post=async(items:DeleteIntent[])=>{
   const body=JSON.stringify({items}),stamp=String(Date.now()),nonce=randomUUID()
   const signature=sign(null,Buffer.from(['POST',route,stamp,nonce,createHash('sha256').update(body).digest('hex')].join('\n')),keys.privateKey).toString('base64url')
   return fetch(`http://127.0.0.1:${address.port}`+route,{method:'POST',body,headers:{'x-nikkisync-device-id':'phone','x-nikkisync-timestamp':stamp,'x-nikkisync-nonce':nonce,'x-nikkisync-signature':signature}})
  }
  const fingerprint=mediaFingerprint(f.db.connection.prepare('SELECT * FROM resources WHERE asset_id=?').all(f.intent.assetId))!
  // Distinct intentions share a source to test transport and authorization only.
  const intents=Array.from({length:500},()=>({...f.intent,id:randomUUID(),mediaFingerprint:fingerprint,batchVerification:true}))
  assert.equal((await post(intents)).status,200);await queue.idle()
  assert.equal((await queue.approveMany(intents.map(item=>item.id))).approved,500)
  const response=await post(intents);assert.equal(response.status,200)
  const challenges=(await response.json() as {items:Array<{id:string;approval:string}>}).items
  const confirmed=intents.map(item=>({...item,approval:challenges.find(row=>row.id===item.id)!.approval}))
  assert.ok(Buffer.byteLength(JSON.stringify({items:confirmed}))>128*1024)
  // An incomplete batch must never grant permission to any member.
  assert.equal((await post(confirmed.slice(0,499))).status,200);assert.ok(queue.list().every(row=>row.state==='confirming'))
  assert.equal((await post(confirmed)).status,200);await queue.idle()
  assert.ok(queue.list('phone').every(row=>row.batchVerified&&row.state==='failed'))
  assert.ok(await readFile(f.source));assert.equal(f.moved.length,0)
  assert.equal((await post([...intents,{...intents[0]!,id:randomUUID()}])).status,400)
  const oversized=await fetch(`http://127.0.0.1:${address.port}`+route,{method:'POST',body:' '.repeat(256*1024+1)})
  assert.equal(oversized.status,413)
 }finally{await mobile.stop();await queue.stop();await f.close()}
})

async function generatedPhotos(f:Awaited<ReturnType<typeof fixture>>,count:number,parts:number){
 const assets=new AssetRepository(f.db),resources=new ResourceRepository(f.db),intents:DeleteIntent[]=[]
 for(let i=0;i<count;i++){
   const assetId='asset_'+i.toString(16).padStart(32,'0'),revision=assets.create({assetId,assetType:'photo',assetState:'ready',discoveredAt:'2026-01-01T00:00:00Z'})
   for(let j=0;j<parts;j++){
     const name=`fixture-${i}-${j}.jpeg`,file=path.join(f.hq,name),bytes=Buffer.from(`generated test ${i}/${j}`);await writeFile(file,bytes)
     const roles=['source_high_quality','source_low_quality','source_primary'] as const
     resources.create({resourceId:`resource_${i}_${j}`,assetId,role:roles[j]!,fileName:name,sourcePath:file,pathKey:file.toLowerCase(),mimeType:'image/jpeg',fileExt:'.jpeg',sizeBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')})
   }
   intents.push({id:randomUUID(),assetId,revision,batchVerification:true,mediaFingerprint:mediaFingerprint(f.db.connection.prepare('SELECT * FROM resources WHERE asset_id=?').all(assetId))!})
 }
 return intents
}
async function confirmedBatch(queue:DeletionQueue,intents:DeleteIntent[]){
 await sync(queue,'phone',intents);assert.equal((await queue.approveMany(intents.map(item=>item.id))).approved,intents.length)
 const challenges=await queue.sync('phone',intents)
 return intents.map(item=>({...item,approval:challenges.find(row=>row.id===item.id)!.approval!}))
}
test('450 distinct photos spanning native chunks keep exact partial results and never replay failed files',async()=>{
 const f=await fixture(),calls:string[][]=[]
 let rescans=0
 const queue=new DeletionQueue(f.db,()=>[f.hq],async()=>{rescans++},undefined,()=>100000,undefined,{
  exportsFor:()=>[],recycleMany:async files=>{
   calls.push(files.map(file=>file.path));const results=[]
   for(const file of files){
    // A single in-use file is explicitly refused, not silently deleted or retried.
    if(path.basename(file.path)==='fixture-334-0.jpeg'){results.push({path:file.path,recycled:false,reason:'not_recycled'});continue}
    await rename(file.path,file.path+'.recycled');results.push({path:file.path,recycled:true})
   }return results
  }
 })
 try{
  const intents=await generatedPhotos(f,450,3),confirmed=await confirmedBatch(queue,intents)
  await sync(queue,'phone',confirmed)
  assert.deepEqual(calls.map(chunk=>chunk.length),[300,300,300,300,150]);assert.equal(new Set(calls.flat()).size,1350);assert.equal(rescans,1)
  for(const chunk of calls)assert.equal(new Set(chunk.map(file=>path.basename(file).split('-')[1])).size*3,chunk.length)
  const result=queue.list('phone');assert.equal(result.filter(row=>row.state==='recycled').length,449)
  assert.equal(result.filter(row=>row.state==='failed').length,1);assert.match(result.find(row=>row.state==='failed')!.message,/2\/3/)
  assert.ok(await readFile(path.join(f.hq,'fixture-334-0.jpeg')));assert.ok(await readFile(f.source))
  // Both result polling and replay preserve the tombstone, without another helper call.
  await sync(queue,'phone',confirmed);await sync(queue,'phone',intents.map(item=>({...item,resultAck:true})))
  assert.equal(calls.length,5);assert.equal(queue.list().length,0)
 }finally{await queue.stop();await f.close()}
})

test('500 photos persist finished chunks, isolate the interrupted dispatch and require fresh confirmation for the rest',async()=>{
 const f=await fixture(),backup=path.join(f.root,'checkpoint.db'),started=deferred(),hold=deferred()
 let calls=0,replays=0
 const queue=new DeletionQueue(f.db,()=>[f.hq],async()=>{},undefined,()=>100000,undefined,{
  exportsFor:()=>[],recycleMany:async files=>{
   calls++
   if(calls===2||files.length>100){
    await rename(files[0]!.path,files[0]!.path+'.recycled')
    started.resolve();await hold.promise;throw Error('private helper failure')
   }
   for(const file of files)await rename(file.path,file.path+'.recycled')
   return files.map(file=>({path:file.path,recycled:true}))
  }
 })
 try{
  const intents=await generatedPhotos(f,500,1),confirmed=await confirmedBatch(queue,intents)
  await queue.sync('phone',confirmed);await Promise.race([started.promise,queue.idle()])
  // Freeze the actual SQLite state at the failure boundary. Never terminate a user process.
  f.db.connection.prepare('VACUUM INTO ?').run(backup)
  const during=queue.list('phone')
  assert.equal(during.filter(r=>r.state==='recycled').length,100)
  assert.equal(during.filter(r=>r.state==='executing').length,100)
  assert.equal(during.filter(r=>r.state==='queued').length,300)
  await queue.sync('phone',[{...confirmed[499]!,cancel:true}])
  hold.resolve();await queue.idle()
  assert.equal(calls,2)
  const finished=queue.list('phone')
  assert.equal(finished.filter(r=>r.state==='failed').length,100)
  assert.equal(finished.filter(r=>r.state==='pending').length,299)
  assert.equal(finished.filter(r=>r.state==='cancelled').length,1)
  assert.doesNotMatch(JSON.stringify(finished),/private helper failure|momo-organizer-/)
  const db=new DatabaseManager(backup);db.initialize(fixtureSchema)
  const restored=new DeletionQueue(db,()=>[f.hq],async()=>{},async()=>{replays++},()=>100000)
  try{
   const rows=await sync(restored,'phone',confirmed)
   assert.equal(rows.filter(r=>r.state==='recycled').length,100)
   assert.equal(rows.filter(r=>r.state==='failed'&&/中断.*回收站/.test(r.message)).length,100)
   assert.equal(rows.filter(r=>r.state==='pending'&&!r.approval).length,300)
   assert.equal(replays,0);assert.equal((await restored.approveMany([intents[0]!.id,intents[100]!.id])).approved,0)
   assert.ok(await readFile(path.join(f.hq,'fixture-499-0.jpeg')))
  }finally{
   await restored.stop();db.close()
   // Bun on Windows can keep SQLite statements alive after close() until GC.
   // Release those references before the fixture removes its temporary snapshot.
   ;(globalThis as {Bun?:{gc(full:boolean):void}}).Bun?.gc(true)
  }
 }finally{hold.resolve();await queue.stop();await f.close()}
})

test('400 photos recheck originals, associated copies and scope between chunks and retain local outcomes after phone receipts',async()=>{
 const f=await fixture(),moved=new Set<string>(),file=(i:number,j:number)=>path.join(f.hq,`fixture-${i}-${j}.jpeg`)
 let calls=0
 const queue=new DeletionQueue(f.db,()=>[f.hq],async()=>{},undefined,()=>100000,undefined,{
  exportsFor:()=>[],recycleMany:async files=>{
   if(++calls===1){
    await rename(file(101,0),file(101,0)+'.moved')
    await writeFile(file(102,0),Buffer.alloc((await readFile(file(102,0))).length,7))
    await link(file(103,0),path.join(f.root,'outside.jpeg'))
   }
   const result=[]
   for(const entry of files){
    if(entry.path===file(104,1)){result.push({path:entry.path,recycled:false,reason:'not_recycled'});continue}
    await rename(entry.path,entry.path+'.recycled');moved.add(entry.path)
    result.push({path:entry.path,recycled:true})
   }
   return result.reverse()
  }
 })
 const server=createDesktopControlServer({deletions:queue,getStatus:()=>new DesktopStatusService(f.db).getStatus({host:'127.0.0.1',port:28080}),createPairingUri:()=>'',qrSvg:async()=>'<svg/>'})
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
 try{
  const intents=await generatedPhotos(f,400,2),confirmed=await confirmedBatch(queue,intents)
  const rows=await sync(queue,'phone',confirmed)
  assert.equal(rows.filter(r=>r.state==='changed').length,3)
  for(const i of [101,102,103])assert.ok(await readFile(file(i,1)))
  assert.ok(await readFile(file(102,0)));assert.ok(await readFile(path.join(f.root,'outside.jpeg')))
  assert.equal(moved.size,793);assert.equal(calls,4)
  assert.equal(rows.filter(r=>r.state==='recycled').length,396)
  assert.match(rows.find(r=>r.state==='failed')!.message,/1\/2/)
  await queue.sync('phone',intents.map(item=>({...item,resultAck:true})))
  const address=server.address();assert.ok(address&&typeof address==='object')
  const url='http://127.0.0.1:'+address.port
  const token=/name="nikkisync-desktop-token" content="([^"]+)"/.exec(await (await fetch(url)).text())![1]!
  const local=async()=>((await (await fetch(url+'/api/organizer',{headers:{'X-NikkiSync-Desktop-Token':token}})).json()) as {items:{id:string;message:string}[]}).items
  const results=await local();assert.equal(results.length,400)
  assert.match(results.find(item=>item.id===intents[101]!.id)!.message,/fixture-101-0\.jpeg.*原位置缺失/)
  assert.match(results.find(item=>item.id===intents[102]!.id)!.message,/fixture-102-1\.jpeg.*未提交/)
  assert.ok(rows.every(row=>!row.message.includes('fixture-')))
  const receipt=results.find(item=>item.id===intents[104]!.id)!.message
  assert.match(receipt,/fixture-104-0\.jpeg.*已回收/);assert.match(receipt,/fixture-104-1\.jpeg.*未回收/);assert.doesNotMatch(receipt,/momo-organizer-/)
  await queue.dismiss([intents[104]!.id]);await sync(queue,'phone',confirmed)
  assert.equal((await local()).length,399);assert.equal(calls,4)
 }finally{await new Promise<void>(r=>server.close(()=>r()));await queue.stop();await f.close()}
})

test('a failed queue write cannot dispatch a prefix of a signed batch',async()=>{
 const f=await fixture()
 try{
  const intents=(await twoPhotos(f)).map(item=>({...item,batchVerification:true}))
  const confirmed=await confirmedBatch(f.queue,intents)
  f.db.connection.exec("CREATE TEMP TRIGGER refuse_second BEFORE UPDATE OF state ON organizer_deletions WHEN NEW.state='queued' AND (SELECT count(*) FROM organizer_deletions WHERE state='queued')>0 BEGIN SELECT RAISE(ABORT,'simulated write failure'); END")
  await assert.rejects(f.queue.sync('phone',confirmed),/simulated write failure/)
  await f.queue.idle()
  assert.deepEqual(f.moved,[])
  assert.ok(f.queue.list('phone').every(item=>item.state==='confirming'))
 }finally{await f.close()}
})

test('failure persisting a helper result cannot strand its first entry or allow replay',async()=>{
 const f=await fixture()
 try{
  const intents=(await twoPhotos(f)).map(item=>({...item,batchVerification:true}))
  const confirmed=await confirmedBatch(f.queue,intents)
  f.db.connection.exec("CREATE TEMP TRIGGER refuse_receipt BEFORE UPDATE OF state ON organizer_deletions WHEN NEW.state='recycled' BEGIN SELECT RAISE(ABORT,'simulated receipt failure'); END")
  await sync(f.queue,'phone',confirmed)
  assert.equal(f.moved.length,3)
  assert.equal(f.queue.list('phone').filter(item=>item.state==='failed'&&item.message.includes('中断')).length,2)
  assert.equal(f.queue.activity().active,0)
  await sync(f.queue,'phone',confirmed)
  assert.equal(f.moved.length,3)
 }finally{await f.close()}
})

test('an incomplete receipt cannot infer success from a missing file or start the next chunk',async()=>{
 const f=await fixture();let calls=0
 const queue=new DeletionQueue(f.db,()=>[f.hq],async()=>{},undefined,()=>100000,undefined,{
  exportsFor:()=>[],recycleMany:async files=>{
   calls++
   for(const file of files)await rename(file.path,file.path+'.recycled')
   return files.slice(1).map(file=>({path:file.path,recycled:true}))
  }
 })
 try{
  const intents=await generatedPhotos(f,101,2),confirmed=await confirmedBatch(queue,intents)
  await sync(queue,'phone',confirmed);await sync(queue,'phone',confirmed)
  const rows=queue.desktopList()
  assert.equal(calls,1)
  assert.equal(rows.filter(row=>row.state==='recycled').length,99)
  const partial=rows.find(row=>row.state==='failed')!
  assert.match(partial.message,/1\/2/);assert.match(partial.message,/fixture-0-0\.jpeg.*结果待核对/)
  assert.equal(rows.find(row=>row.id===intents[100]!.id)!.state,'pending')
  assert.ok(await readFile(path.join(f.hq,'fixture-100-0.jpeg')))
 }finally{await queue.stop();await f.close()}
})

test('restart isolates damaged and empty deletion plans without blocking or replaying other entries',async()=>{
 const f=await fixture()
 try{
  const intents=(await twoPhotos(f)).map(item=>({...item,batchVerification:true}))
  const confirmed=await confirmedBatch(f.queue,intents)
  await f.queue.stop()
  const broken=randomUUID(),empty=randomUUID()
  const insert=f.db.connection.prepare("INSERT INTO organizer_deletions(id,device,asset_id,state,plan,message,lease) VALUES(?,'phone',?,?,?,'',100000)")
  insert.run(broken,f.intent.assetId,'executing','{')
  insert.run(empty,f.intent.assetId,'queued','{"files":[],"revision":0}')
  const recovered=new DeletionQueue(f.db,()=>[f.hq],async()=>{},async file=>{f.moved.push(file.path)},()=>100000)
  try{
   await sync(recovered,'phone',confirmed)
   const rows=recovered.desktopList()
   assert.equal(rows.filter(row=>row.state==='pending').length,2)
   for(const id of [broken,empty]){
    const item=rows.find(row=>row.id===id)!
    assert.equal(item.state,'failed');assert.equal(item.count,0);assert.match(item.message,/记录不完整/)
    await assert.rejects(recovered.decide(id,true),/not_pending/)
   }
   assert.deepEqual(f.moved,[])
  }finally{await recovered.stop()}
 }finally{await f.close()}
})

test('repeated single approval cannot rotate the outstanding mobile challenge',async()=>{
 const f=await fixture()
 try{
  await sync(f.queue,'phone',[f.intent]);await f.queue.decide(f.intent.id,true)
  const challenge=f.queue.list('phone')[0]!.approval!
  await f.queue.decide(f.intent.id,true)
  assert.equal(f.queue.list('phone')[0]!.approval,challenge)
  await sync(f.queue,'phone',[{...f.intent,approval:challenge}])
  await sync(f.queue,'phone',[{...f.intent,approval:challenge}])
  assert.equal(f.moved.length,2)
 }finally{await f.close()}
})

test('legacy helper success while the path still exists is uncertain and stops associated files',async()=>{
 const f=await fixture();let calls=0
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},async()=>{calls++},()=>100000)
 try{
  await sync(queue,'phone',[f.intent]);await queue.decide(f.intent.id,true)
  const approval=queue.list('phone')[0]!.approval!
  const result=await sync(queue,'phone',[{...f.intent,approval}])
  assert.equal(result[0]!.state,'failed');assert.match(result[0]!.message,/0\/2.*回收站/)
  assert.equal(calls,1);assert.ok(await readFile(f.source));assert.ok(await readFile(f.copy))
 }finally{await queue.stop();await f.close()}
})

test('content proof accepts metadata-only revisions and rejects real media changes',async()=>{
 const f=await fixture();try{
  const fingerprint=mediaFingerprint(f.db.connection.prepare('SELECT * FROM resources WHERE asset_id=?').all(f.intent.assetId))!
  new AssetRepository(f.db).updateMetadata(f.intent.assetId,{camera:{focalLength:50}})
  const intent={...f.intent,mediaFingerprint:fingerprint,batchVerification:true}
  await sync(f.queue,'phone',[intent]);assert.equal(f.queue.list()[0]?.state,'pending');assert.equal(f.moved.length,0)
  const wrong={...intent,id:randomUUID(),mediaFingerprint:'0'.repeat(64)};await sync(f.queue,'phone',[wrong]);assert.equal(f.queue.list().find(row=>row.id===wrong.id)?.state,'changed');assert.equal(f.moved.length,0)
 }finally{await f.close()}
})

test('unrelated scan roots do not invalidate a prepared batch while removing its source scope still refuses recycling',async()=>{
 const f=await fixture(),unrelated=path.join(f.root,'unrelated');await mkdir(unrelated)
 let roots=f.scanner.getScanRoots(),calls=0
 const queue=new DeletionQueue(f.db,()=>roots,async()=>{},undefined,()=>100000,undefined,{
  exportsFor:()=>[],recycleMany:async files=>{calls++;return files.map(file=>({path:file.path,recycled:false,reason:'generated_refusal'}))}
 })
 try{
  const intent={...f.intent,batchVerification:true,mediaFingerprint:mediaFingerprint(f.db.connection.prepare('SELECT * FROM resources WHERE asset_id=?').all(f.intent.assetId))!}
  await sync(queue,'phone',[intent]);roots=[...roots,unrelated]
  await queue.approveMany([intent.id]);const challenge=(await queue.sync('phone',[intent]))[0]!.approval!
  roots=roots.filter(root=>root!==unrelated)
  await sync(queue,'phone',[{...intent,approval:challenge}]);assert.equal(calls,1);assert.equal(queue.list()[0]?.state,'failed')
  const next={...intent,id:randomUUID()};await sync(queue,'phone',[next]);await queue.approveMany([next.id])
  const approval=(await queue.sync('phone',[next])).find(row=>row.id===next.id)!.approval!
  roots=[unrelated];await sync(queue,'phone',[{...next,approval}])
  assert.equal(calls,1);assert.equal(queue.list().find(row=>row.id===next.id)?.state,'changed');assert.ok(await readFile(f.source))
 }finally{await queue.stop();await f.close()}
})

test('hard-linked originals stay untouched and explain the safety restriction instead of asking users to resync forever',async()=>{
 const f=await fixture(),alias=path.join(f.root,'generated-hardlink.jpeg')
 try{
  await link(f.source,alias)
  await sync(f.queue,'phone',[{...f.intent,batchVerification:true}])
  assert.equal(f.queue.list()[0]?.state,'changed');assert.match(f.queue.list()[0]!.message,/硬链接/)
  assert.ok(!f.queue.list()[0]!.message.includes(f.root));assert.equal(f.moved.length,0)
  assert.deepEqual(await readFile(f.source),await readFile(alias))
  await rm(alias);await sync(f.queue,'phone',[{...f.intent,id:randomUUID(),batchVerification:true}])
  assert.equal(f.queue.list().filter(row=>row.state==='pending').length,1);assert.equal(f.moved.length,0)
 }finally{await f.close()}
})

test('hard-linked photos include each verified in-scope name in the confirmation and one batch',async()=>{
 const f=await fixture(),alias=path.join(f.hq,'linked-photo.jpeg'),other=path.join(f.hq,'unrelated.jpeg')
 await link(f.source,alias);await writeFile(other,'unrelated')
 const moved:string[]=[]
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},undefined,()=>100000,undefined,{
  exportsFor:()=>[],hardLinksFor:async()=>[f.source,alias],recycleMany:async files=>{
   for(const file of files){moved.push(file.path);await rename(file.path,file.path+'.recycled')}
   return files.map(file=>({path:file.path,recycled:true}))
  }
 })
 try{
  const intent={...f.intent,batchVerification:true}
  await sync(queue,'phone',[intent]);const item=queue.list()[0]!
  assert.equal(item.state,'pending');assert.equal(item.count,2);assert.deepEqual(new Set(item.files.map(file=>file.name)),new Set(['photo.jpeg','linked-photo.jpeg']))
  assert.deepEqual(new Set(item.files.map(file=>file.location)),new Set([f.source,alias]));assert.ok(!JSON.stringify(queue.list('phone')).includes(f.root))
  assert.ok(await queue.preview(intent.id),'hard-linked photos remain previewable before confirmation')
  assert.equal(moved.length,0);await queue.approveMany([intent.id]);const approval=(await queue.sync('phone',[intent]))[0]!.approval!
  await sync(queue,'phone',[{...intent,approval}]);assert.equal(queue.list()[0]?.state,'recycled')
  assert.deepEqual(new Set(moved),new Set([f.source,alias]));assert.equal(await readFile(other,'utf8'),'unrelated')
  assert.deepEqual(await readFile(f.source+'.recycled'),await readFile(alias+'.recycled'))
 }finally{await queue.stop();await f.close()}
})

test('older phone confirmation also recycles each approved hard-link name',async()=>{
 const f=await fixture(),alias=path.join(f.hq,'legacy-alias.jpeg');await link(f.source,alias)
 const moved:string[]=[]
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},async file=>{moved.push(file.path);await rename(file.path,file.path+'.recycled')},()=>100000,undefined,{
  exportsFor:()=>[],hardLinksFor:async()=>[f.source,alias]
 })
 try{
  await sync(queue,'phone',[f.intent]);assert.equal(queue.list()[0]?.state,'pending')
  await queue.decide(f.intent.id,true);const approval=(await queue.sync('phone',[f.intent]))[0]!.approval!
  await sync(queue,'phone',[{...f.intent,approval}]);assert.equal(queue.list()[0]?.state,'recycled')
  assert.deepEqual(new Set(moved),new Set([f.source,alias]))
 }finally{await queue.stop();await f.close()}
})

test('hard-link names outside the scan scope are disclosed and preserved',async()=>{
 const f=await fixture(),outside=path.join(f.root,'outside.jpeg');await link(f.source,outside)
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},undefined,()=>100000,undefined,{
  exportsFor:()=>[],hardLinksFor:async()=>[f.source,outside],recycleMany:async files=>{
   for(const file of files)await rename(file.path,file.path+'.recycled')
   return files.map(file=>({path:file.path,recycled:true}))
  }
 })
 try{
  const intent={...f.intent,batchVerification:true};await sync(queue,'phone',[intent]);const item=queue.list()[0]!
  assert.equal(item.state,'pending');assert.equal(item.count,1);assert.equal(item.hardLinksOutside,1)
  await queue.approveMany([intent.id]);const approval=(await queue.sync('phone',[intent]))[0]!.approval!
  await sync(queue,'phone',[{...intent,approval}]);assert.equal(queue.list()[0]?.state,'recycled')
  assert.deepEqual(await readFile(f.source+'.recycled'),await readFile(outside));assert.equal(f.moved.length,0)
 }finally{await queue.stop();await f.close()}
})

test('a new hard link while checking a later photo excludes the earlier photo before native dispatch',async()=>{
 const f=await fixture(),submitted:string[]=[]
 const second=path.join(f.hq,'second.jpeg'),alias=path.join(f.hq,'second-alias.jpeg'),outside=path.join(f.root,'new-link.jpeg')
 let armed=false
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},undefined,()=>100000,undefined,{
  exportsFor:()=>[],hardLinksFor:async()=>{
   if(armed){armed=false;await link(f.source,outside)}
   return [second,alias]
  },recycleMany:async files=>{
   submitted.push(...files.map(file=>file.path))
   return files.map(file=>({path:file.path,recycled:false}))
  }
 })
 try{
  const intents=(await twoPhotos(f)).map(item=>({...item,batchVerification:true}))
  await link(second,alias)
  const confirmed=await confirmedBatch(queue,intents)
  armed=true
  const rows=await sync(queue,'phone',confirmed)
  assert.deepEqual(new Set(submitted),new Set([second,alias]))
  assert.equal(rows.find(row=>row.id===f.intent.id)!.state,'changed')
  assert.deepEqual(await readFile(f.source),await readFile(outside))
 }finally{await queue.stop();await f.close()}
})

test('a hard link added after confirmation stops that photo before recycling',async()=>{
 const f=await fixture(),alias=path.join(f.hq,'alias.jpeg'),newAlias=path.join(f.hq,'new-alias.jpeg');await link(f.source,alias)
 let names=[f.source,alias],calls=0
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},undefined,()=>100000,undefined,{
  exportsFor:()=>[],hardLinksFor:async()=>names,recycleMany:async()=>{calls++;throw Error('must not recycle')}
 })
 try{
  const intent={...f.intent,batchVerification:true};await sync(queue,'phone',[intent]);await queue.approveMany([intent.id])
  const approval=(await queue.sync('phone',[intent]))[0]!.approval!
  await link(f.source,newAlias);names=[...names,newAlias]
  await sync(queue,'phone',[{...intent,approval}]);assert.equal(queue.list()[0]?.state,'changed')
  assert.match(queue.list()[0]!.message,/硬链接位置已变化/);assert.equal(calls,0)
  assert.deepEqual(await readFile(f.source),await readFile(newAlias))
 }finally{await queue.stop();await f.close()}
})

test('partial hard-link recycle reports the exact result and never retries automatically',async()=>{
 const f=await fixture(),alias=path.join(f.hq,'partial-alias.jpeg');await link(f.source,alias)
 let calls=0
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},undefined,()=>100000,undefined,{
  exportsFor:()=>[],hardLinksFor:async()=>[f.source,alias],recycleMany:async files=>{
   calls++;await rename(f.source,f.source+'.recycled')
   return files.map(file=>({path:file.path,recycled:file.path===f.source,reason:file.path===f.source?'recycled':'unavailable'}))
  }
 })
 try{
  const intent={...f.intent,batchVerification:true};await sync(queue,'phone',[intent]);await queue.approveMany([intent.id])
  const approval=(await queue.sync('phone',[intent]))[0]!.approval!
  await sync(queue,'phone',[{...intent,approval}]);assert.equal(queue.list()[0]?.state,'failed')
  assert.match(queue.list()[0]!.message,/已回收 1\/2/);assert.deepEqual(await readFile(f.source+'.recycled'),await readFile(alias))
  await sync(queue,'phone',[{...intent,approval}]);assert.equal(calls,1)
 }finally{await queue.stop();await f.close()}
})

test('a missing source gets an actionable diagnostic without exposing its absolute path',async()=>{
 const f=await fixture();try{
  await rename(f.source,f.source+'.held')
  await sync(f.queue,'phone',[{...f.intent,batchVerification:true}])
  assert.equal(f.queue.list()[0]?.state,'changed');assert.match(f.queue.list()[0]!.message,/关联文件.*不存在|关联文件.*移动/)
  assert.ok(!f.queue.list()[0]!.message.includes(f.root));assert.equal(f.moved.length,0)
 }finally{await f.close()}
})
test('one acknowledged new-client batch completes without further phone heartbeats and uses one native batch',async()=>{
 const f=await fixture(),started=deferred(),hold=deferred();let now=100000,calls=0,rescans=0
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{rescans++;await f.scanner.fullScan()},undefined,()=>now,undefined,{
  exportsFor:source=>f.scanner.exactExportCopies(source),
  recycleMany:async files=>{calls++;started.resolve();await hold.promise;const out=[];for(const file of files){await rename(file.path,file.path+'.recycled');out.push({path:file.path,recycled:true})}return out}
 })
 try{
  const intents=(await twoPhotos(f)).map(item=>({...item,batchVerification:true,mediaFingerprint:mediaFingerprint(f.db.connection.prepare('SELECT * FROM resources WHERE asset_id=?').all(item.assetId))!}))
  await sync(queue,'phone',intents);await queue.approveMany(intents.map(item=>item.id));const challenge=await queue.sync('phone',intents)
  assert.equal(new Set(challenge.filter(item=>item.state==='confirming').map(item=>item.approval)).size,1)
  await queue.sync('phone',[{...intents[0]!,approval:challenge.find(item=>item.id===intents[0]!.id)!.approval!}]);assert.equal(calls,0)
  await queue.sync('phone',intents.map(item=>({...item,approval:challenge.find(row=>row.id===item.id)!.approval!})));await started.promise
  now+=180000;hold.resolve();await queue.idle();assert.equal(calls,1);assert.equal(rescans,1);assert.ok(queue.list().every(item=>item.state==='recycled'));assert.equal(queue.activity().catalogPasses,0)
 }finally{hold.resolve();await queue.stop();await f.close()}
})
test('large deletion previews are encoded once and failure dismissal never recreates or deletes an intention',async()=>{
 const f=await fixture();let encodes=0
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},async()=>{throw Error('must not recycle')},()=>100000,undefined,{
  preview:async file=>{encodes++;assert.ok(file.size>8*1024*1024);return Buffer.from([255,216,255,217])}
 })
 try{
  await rm(f.copy);await writeFile(f.source,Buffer.concat([Buffer.from([255,216,255,218,0,2,1,2,3,255,217]),Buffer.alloc(9*1024*1024)]));await f.scanner.fullScan()
  const revision=Number(f.db.connection.prepare('SELECT revision FROM assets WHERE asset_id=?').get(f.intent.assetId).revision),intent={...f.intent,revision}
  await sync(queue,'phone',[intent]);assert.ok(await queue.preview(intent.id));assert.ok(await queue.preview(intent.id));assert.equal(encodes,1)
  const failed={...intent,id:randomUUID(),revision:revision-1};await sync(queue,'phone',[failed]);assert.equal(queue.list().find(row=>row.id===failed.id)?.state,'changed')
  await queue.dismiss([failed.id]);assert.ok(!queue.list().some(row=>row.id===failed.id));assert.equal(queue.list('phone').find(row=>row.id===failed.id)?.state,'changed')
  await queue.sync('phone',[failed]);assert.ok(!queue.list().some(row=>row.id===failed.id));assert.ok(await readFile(f.source));assert.equal(f.moved.length,0)
 }finally{await queue.stop();await f.close()}
})

test('modern batch cancellation wins, an unrelated challenge cannot authorize, and a missing member pauses the batch',async()=>{
 const f=await fixture();try{
  const intents=(await twoPhotos(f)).map(item=>({...item,batchVerification:true}));await sync(f.queue,'phone',intents);await f.queue.approveMany(intents.map(item=>item.id))
  const challenge=await f.queue.sync('phone',intents),approval=challenge[0]!.approval!
  await sync(f.queue,'phone',intents.map(item=>({...item,approval:'batch:wrong'})));assert.equal(f.moved.length,0)
  await sync(f.queue,'phone',[{...intents[0]!,approval}]);assert.equal(f.moved.length,0);assert.ok(f.queue.list().every(item=>item.state==='confirming'))
  await sync(f.queue,'phone',[{...intents[0]!,cancel:true,approval},{...intents[1]!,approval}])
  assert.equal(f.queue.list().find(item=>item.id===intents[0]!.id)?.state,'cancelled');assert.equal(f.queue.list().find(item=>item.id===intents[1]!.id)?.state,'recycled');assert.deepEqual(f.moved,[path.join(f.hq,'second.jpeg')])
 }finally{await f.close()}
})

test('failure acknowledgements retain replay protection and large old histories stay out of normal responses',async()=>{
 const f=await fixture();try{
  await sync(f.queue,'phone',[f.intent]);const plan=String(f.db.connection.prepare('SELECT plan FROM organizer_deletions WHERE id=?').get(f.intent.id).plan)
  f.db.transaction(()=>{for(let i=0;i<2000;i++)f.db.connection.prepare("INSERT INTO organizer_deletions(id,device,asset_id,state,plan,message,lease,approval) VALUES(?,?,?,'failed',?,'retained',0,'')").run(randomUUID(),'phone',f.intent.assetId,plan)})
  assert.equal(f.queue.list().length,51);assert.equal((await f.queue.sync('phone',[])).length,1)
  const failed=f.queue.list().find(item=>item.state==='failed')!,receipt={...f.intent,id:failed.id,resultAck:true}
  await assert.rejects(f.queue.sync('other',[receipt]),/invalid_intents/);assert.ok(f.queue.list().some(item=>item.id===failed.id))
  const result=await f.queue.sync('phone',[receipt]);assert.equal(result.find(item=>item.id===failed.id)?.resultAcknowledged,true)
  await f.queue.dismiss([f.intent.id],true);assert.equal(f.queue.list().length,1);assert.equal(f.queue.list()[0]?.state,'pending')
  await f.queue.sync('phone',[{...receipt,resultAck:false}]);assert.equal(f.queue.list().length,1);assert.equal(f.moved.length,0)
  assert.equal(Number(f.db.connection.prepare('SELECT COUNT(*) AS n FROM organizer_deletions').get().n),2001)
 }finally{await f.close()}
})

test('supplemental native metadata photos recycle only their verified original and exact export copy',async()=>{
 const f=await fixture(),folder=path.join(path.dirname(f.hq),'CloudPhotos'),copy=path.join(f.screen,'CloudExport.jpeg')
 await mkdir(folder)
 const jpeg=Buffer.from([255,216,255,218,0,2,10,20,30,255,217]),file=path.join(folder,'CloudOriginal.jpeg')
 await writeFile(file,Buffer.concat([jpeg,Buffer.from('own game parameters')]))
 await writeFile(copy,jpeg);await f.scanner.fullScan()
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),()=>f.scanner.fullScan(),undefined,()=>100000,undefined,{
  exportsFor:source=>f.scanner.exactExportCopies(source),recycleMany:async files=>{for(const item of files)await rename(item.path,item.path+'.recycled');return files.map(item=>({path:item.path,recycled:true}))}
 })
 try{
  const asset=f.db.connection.prepare('SELECT a.asset_id,a.revision FROM assets a JOIN resources r ON a.asset_id=r.asset_id WHERE r.source_path=?').get(file)
  const intent={id:randomUUID(),assetId:String(asset.asset_id),revision:Number(asset.revision),batchVerification:true}
  await sync(queue,'phone',[intent]);assert.equal(queue.list()[0]?.count,2)
  await queue.approveMany([intent.id]);const challenge=(await queue.sync('phone',[intent]))[0]!.approval!
  await sync(queue,'phone',[{...intent,approval:challenge}]);assert.equal(queue.list()[0]?.state,'recycled')
  assert.ok(await readFile(file+'.recycled'));assert.ok(await readFile(copy+'.recycled'));assert.ok(await readFile(f.source));assert.ok(await readFile(f.copy))
 }finally{await queue.stop();await f.close()}
})

test('export lookup refreshes after deletion and restoration without rescanning unrelated images during preparation',async()=>{
 const f=await fixture();try{
  assert.deepEqual(f.scanner.exactExportCopies(f.source).map(file=>file.path),[f.copy]);await rename(f.copy,f.copy+'.held');await f.scanner.fullScan();assert.equal(f.scanner.exactExportCopies(f.source).length,0)
  await rename(f.copy+'.held',f.copy);await f.scanner.fullScan();assert.deepEqual(f.scanner.exactExportCopies(f.source).map(file=>file.path),[f.copy])
  await writeFile(f.copy,Buffer.from([255,216,255,218,0,2,9,9,9,255,217]));await f.scanner.fullScan();assert.equal(f.scanner.exactExportCopies(f.source).length,0)
 }finally{await f.close()}
})

test('a misleading or incomplete native result never reports recycling while the source still exists',async()=>{
 const f=await fixture();const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},undefined,()=>100000,undefined,{
  exportsFor:()=>[],recycleMany:async files=>files.map(file=>({path:file.path,recycled:true}))
 });try{
  const intent={...f.intent,batchVerification:true};await sync(queue,'phone',[intent]);await queue.approveMany([intent.id]);const challenge=await queue.sync('phone',[intent]);await sync(queue,'phone',[{...intent,approval:challenge[0]!.approval!}]);
  assert.equal(queue.list()[0]?.state,'failed');assert.ok(await readFile(f.source));assert.equal(f.moved.length,0)
 }finally{await queue.stop();await f.close()}
})
test('deletion is intent-only until desktop approval AND fresh phone challenge; exports recycled, unknown companions kept',async()=>{
 const f=await fixture();try{
  const first=await sync(f.queue,'phone',[f.intent]);assert.equal(first[0]?.state,'pending');assert.equal(first[0]?.count,2);assert.equal(f.moved.length,0)
  await f.queue.decide(f.intent.id,true);assert.equal(f.moved.length,0)
  const ack=await sync(f.queue,'phone',[f.intent]);assert.equal(ack[0]?.state,'confirming');assert.equal(f.moved.length,0)
  const done=await sync(f.queue,'phone',[{...f.intent,approval:ack[0]!.approval!}]);assert.equal(done[0]?.state,'recycled');assert.equal(f.moved.length,2)
  await sync(f.queue,'phone',[f.intent]);assert.equal(f.moved.length,2)
  assert.equal(await readFile(path.join(f.hq,'photo.bin'),'utf8'),'unrecognized companion retained');assert.equal(await readFile(path.join(f.screen,'other.jpeg'),'utf8'),'different image')
  await rename(f.source+'.recycled',f.source);await rename(f.copy+'.recycled',f.copy);await f.scanner.fullScan();
  const restored=f.db.connection.prepare('SELECT asset_state,revision FROM assets WHERE asset_id=?').get(f.intent.assetId);assert.equal(restored.asset_state,'ready');assert.ok(Number(restored.revision)>f.intent.revision)
 }finally{await f.close()}
})
test('offline cancellation wins over an acknowledged desktop approval and replay cannot reopen it',async()=>{
 const f=await fixture();try{await sync(f.queue,'phone',[f.intent]);await f.queue.decide(f.intent.id,true);const ack=await sync(f.queue,'phone',[f.intent]);
  await sync(f.queue,'phone',[{...f.intent,cancel:true,approval:ack[0]!.approval!}]);await sync(f.queue,'phone',[f.intent]);assert.equal(f.queue.list()[0]?.state,'cancelled');assert.equal(f.moved.length,0)
  await assert.rejects(f.queue.decide(f.intent.id,true));await assert.rejects(sync(f.queue,'other',[f.intent]))
 }finally{await f.close()}
})

test('bulk approval uses an explicit online pending snapshot and preserves mobile cancellation and fresh challenges',async()=>{
 const f=await fixture();try{
  const second=path.join(f.hq,'second.jpeg');await writeFile(second,Buffer.from([255,216,255,218,0,2,4,5,6,255,217]));await f.scanner.fullScan()
  const asset=f.db.connection.prepare('SELECT a.asset_id,a.revision FROM assets a JOIN resources r ON a.asset_id=r.asset_id WHERE r.source_path=?').get(second)
  const current=f.db.connection.prepare('SELECT revision FROM assets WHERE asset_id=?').get(f.intent.assetId)
  const first={...f.intent,revision:Number(current.revision)},next={id:randomUUID(),assetId:String(asset.asset_id),revision:Number(asset.revision)}
  const offline={...first,id:randomUUID()},cancelled={...first,id:randomUUID()},unselected={...first,id:randomUUID()}
  await sync(f.queue,'offline-phone',[offline]);f.advance();await sync(f.queue,'phone',[first,next,cancelled,unselected]);await sync(f.queue,'phone',[{...cancelled,cancel:true}])
  const result=await f.queue.approveMany([first.id,next.id,offline.id,cancelled.id,randomUUID()]);assert.equal(result.approved,2);assert.equal(result.skipped,3);assert.equal(f.moved.length,0)
  assert.equal(f.queue.list().find(item=>item.id===unselected.id)?.state,'pending')
  assert.equal(f.queue.list().find(item=>item.id===offline.id)?.state,'pending')
  const ack=await sync(f.queue,'phone',[first,next]);const challenges=ack.filter(item=>item.state==='confirming').map(item=>item.approval)
  const repeated=await f.queue.approveMany([first.id,next.id]);assert.equal(repeated.approved,0);assert.equal(repeated.skipped,2)
  assert.deepEqual(f.queue.list('phone').filter(item=>item.state==='confirming').map(item=>item.approval),challenges);assert.equal(f.moved.length,0)
  await sync(f.queue,'phone',[{...next,approval:'wrong-challenge'}]);assert.equal(f.moved.length,0)
  const firstAck=ack.find(item=>item.id===first.id)!,nextAck=ack.find(item=>item.id===next.id)!
  await sync(f.queue,'phone',[{...first,cancel:true,approval:firstAck.approval!},{...next,approval:nextAck.approval!}])
  assert.equal(f.queue.list().find(item=>item.id===first.id)?.state,'cancelled');assert.equal(f.queue.list().find(item=>item.id===next.id)?.state,'recycled')
  assert.deepEqual(f.moved,[second]);assert.ok(await readFile(f.source));assert.ok(await readFile(f.copy))
  assert.equal((await f.queue.approveMany([next.id])).approved,0)
 }finally{await f.close()}
})

test('invalid bulk requests cannot partially approve records',async()=>{
 const f=await fixture();try{
  await sync(f.queue,'phone',[f.intent])
  for(const ids of [[],[f.intent.id,f.intent.id],[f.intent.id,'invalid'],Array(501).fill(f.intent.id),null,[f.intent.id,1]]){
   await assert.rejects(f.queue.approveMany(ids as string[]),/invalid_ids/);assert.equal(f.queue.list()[0]?.state,'pending')
  }
  assert.equal(f.moved.length,0)
 }finally{await f.close()}
})

test('one desktop approval completes the whole batch while slow work and heartbeats never block each other',async()=>{
 const f=await fixture(),started=deferred(),hold=deferred();let now=100000,blocked=false;const moved:string[]=[]
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),()=>f.scanner.fullScan(),async file=>{if(!blocked){blocked=true;started.resolve();await hold.promise}await rename(file.path,file.path+'.recycled');moved.push(file.path)},()=>now)
 try{
  const intents=await twoPhotos(f);const submitted=await queue.sync('phone',intents)
  assert.ok(submitted.every(row=>row.state==='preparing'));assert.equal(queue.activity().prepared,0);assert.equal(moved.length,0)
  await queue.idle();assert.equal((await queue.approveMany(intents.map(item=>item.id))).approved,2)
  const ack=await queue.sync('phone',intents),requests=intents.map(item=>({...item,approval:ack.find(row=>row.id===item.id)!.approval!}))
  assert.ok((await queue.sync('phone',requests)).every(row=>row.state==='queued'))
  await started.promise
  // Keep the first native operation paused longer than the old whole-batch expiry window.
  for(let i=0;i<4;i++){now+=30000;const status=await queue.sync('phone',requests);assert.ok(status.every(row=>row.online));assert.ok(status.every(row=>['executing','queued'].includes(row.state)))}
  hold.resolve();await queue.idle();assert.ok(queue.list().every(row=>row.state==='recycled'));assert.equal(moved.length,3)
  assert.equal(queue.activity().catalogPasses,2);assert.equal(queue.activity().catalogImages,2)
 }finally{hold.resolve();await queue.stop();await f.close()}
})

test('mobile cancellation of queued work stays responsive during a slow native recycle',async()=>{
 const f=await fixture(),started=deferred(),hold=deferred();let blocked=false;const moved:string[]=[]
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),()=>f.scanner.fullScan(),async file=>{if(!blocked){blocked=true;started.resolve();await hold.promise}await rename(file.path,file.path+'.recycled');moved.push(file.path)},()=>100000)
 try{
  const intents=await twoPhotos(f);await sync(queue,'phone',intents);await queue.approveMany(intents.map(item=>item.id));const ack=await queue.sync('phone',intents)
  await queue.sync('phone',intents.map(item=>({...item,approval:ack.find(row=>row.id===item.id)!.approval!})));await started.promise
  const cancelled=await queue.sync('phone',[{...intents[1]!,cancel:true}]);assert.equal(cancelled.find(row=>row.id===intents[1]!.id)?.state,'cancelled')
  assert.equal(moved.length,0);hold.resolve();await queue.idle();assert.equal(moved.length,2);assert.ok(await readFile(path.join(f.hq,'second.jpeg')))
 }finally{hold.resolve();await queue.stop();await f.close()}
})

test('a genuinely disconnected phone pauses unstarted work rather than silently extending its authorization',async()=>{
 const f=await fixture(),started=deferred(),hold=deferred();let blocked=false,now=100000;const moved:string[]=[]
 const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),()=>f.scanner.fullScan(),async file=>{if(!blocked){blocked=true;started.resolve();await hold.promise}await rename(file.path,file.path+'.recycled');moved.push(file.path)},()=>now)
 try{
  const intents=await twoPhotos(f);await sync(queue,'phone',intents);await queue.approveMany(intents.map(item=>item.id));const ack=await queue.sync('phone',intents)
  await queue.sync('phone',intents.map(item=>({...item,approval:ack.find(row=>row.id===item.id)!.approval!})));await started.promise
  now+=90000;hold.resolve();await queue.idle();assert.equal(moved.length,2);assert.equal(queue.list().find(row=>row.id===intents[1]!.id)?.state,'pending');assert.ok(await readFile(path.join(f.hq,'second.jpeg')))
 }finally{hold.resolve();await queue.stop();await f.close()}
})

test('cancelled preparation and process restart never authorize deletion or strand an unfinished plan',async()=>{
 const f=await fixture();let queue=f.queue
 try{
  await queue.sync('phone',[f.intent]);await assert.rejects(queue.decide(f.intent.id,true),/not_pending/)
  await queue.stop();queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},async()=>{throw Error('must not recycle')},()=>100000)
  assert.equal(queue.list()[0]?.state,'preparing');await sync(queue,'phone',[f.intent]);assert.equal(queue.list()[0]?.state,'pending')
  const other={...f.intent,id:randomUUID()};await queue.sync('phone',[other]);await queue.sync('phone',[{...other,cancel:true}]);await queue.idle();assert.equal(queue.list().find(row=>row.id===other.id)?.state,'cancelled');assert.equal(f.moved.length,0)
 }finally{await queue.stop();await f.close()}
})

test('a signed reconnect heartbeat resumes interrupted preparation without authorizing or replaying deletion',async()=>{
 const f=await fixture();let queue=f.queue
 try{
  await queue.sync('phone',[f.intent]);await queue.stop()
  queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},async()=>{throw Error('must not recycle')},()=>100000)
  assert.equal(queue.list()[0]?.state,'preparing')
  // Another device cannot restart this phone's interrupted preparation.
  await sync(queue,'other',[]);assert.equal(queue.list()[0]?.state,'preparing')
  await sync(queue,'phone',[]);assert.equal(queue.list()[0]?.state,'pending')
  assert.equal(queue.list()[0]?.online,true);assert.equal(queue.list()[0]?.count,2);assert.equal(f.moved.length,0)
  await queue.decide(f.intent.id,false);await sync(queue,'phone',[])
  assert.equal(queue.list()[0]?.state,'rejected');assert.ok(await readFile(f.source));assert.ok(await readFile(f.copy))
 }finally{await queue.stop();await f.close()}
})

test('a capacity rejection does not partially insert a signed batch and explicit cancellations free slots first',async()=>{
 const f=await fixture();try{
  const intents=Array.from({length:499},()=>({...f.intent,id:randomUUID(),batchVerification:true}))
  await sync(f.queue,'phone',intents)
  const additions=Array.from({length:2},()=>({...f.intent,id:randomUUID(),batchVerification:true}))
  await assert.rejects(f.queue.sync('phone',additions),/queue_full/);await f.queue.idle()
  assert.equal(f.queue.list('phone').length,499)
  assert.ok(additions.every(item=>!f.queue.list('phone').some(row=>row.id===item.id)))
  await sync(f.queue,'phone',[{...intents[0]!,cancel:true},...additions])
  assert.equal(f.queue.list('phone').filter(row=>row.state==='pending').length,500)
  assert.equal(f.queue.list('phone').find(row=>row.id===intents[0]!.id)?.state,'cancelled');assert.equal(f.moved.length,0)
  const cancelledBeforeUpload={...f.intent,id:randomUUID(),cancel:true}
  await sync(f.queue,'phone',[cancelledBeforeUpload]);assert.equal(f.queue.list('phone').find(row=>row.id===cancelledBeforeUpload.id)?.state,'cancelled')
 }finally{await f.close()}
})

test('separately approved modern groups sharing an exact export credit only files recycled in this worker pass',async()=>{
 const f=await fixture();try{
  const second=path.join(f.hq,'second.jpeg');await writeFile(second,Buffer.concat([await readFile(f.source),Buffer.from('distinct metadata')]));await f.scanner.fullScan()
  const row=f.db.connection.prepare('SELECT a.asset_id,a.revision FROM assets a JOIN resources r ON a.asset_id=r.asset_id WHERE r.source_path=?').get(second)
  const first=f.db.connection.prepare('SELECT revision FROM assets WHERE asset_id=?').get(f.intent.assetId)
  const intents=[{...f.intent,revision:Number(first.revision),batchVerification:true},{id:randomUUID(),assetId:String(row.asset_id),revision:Number(row.revision),batchVerification:true}]
  await sync(f.queue,'phone',intents)
  for(const intent of intents)await f.queue.decide(intent.id,true)
  const challenges=await f.queue.sync('phone',intents)
  assert.equal(new Set(challenges.map(row=>row.approval)).size,2)
  await sync(f.queue,'phone',intents.map(item=>({...item,approval:challenges.find(row=>row.id===item.id)!.approval!})))
  assert.deepEqual(f.queue.list().map(row=>({state:row.state,message:row.message})),intents.map(()=>({state:'recycled',message:'已移入电脑回收站，可从回收站恢复'})))
  assert.equal(f.moved.length,3);assert.equal(new Set(f.moved).size,3)
 }finally{await f.close()}
})

test('batch file events coalesce after recycling and a full pass covers prior queued watcher events',async()=>{
 const f=await fixture();const rescan=f.scanner.rescanPath.bind(f.scanner);let rescans=0
 f.scanner.rescanPath=async file=>{rescans++;return rescan(file)}
 const notify=(f.scanner as unknown as {watcherChanged(file:string):void}).watcherChanged.bind(f.scanner)
 try{
  await f.scanner.withDeferredWatchEvents(async()=>{
   await rename(f.source,f.source+'.recycled');for(let i=0;i<28;i++)notify(f.source)
   assert.equal(rescans,0);assert.notEqual(f.db.connection.prepare('SELECT asset_state FROM assets WHERE asset_id=?').get(f.intent.assetId).asset_state,'deleted')
  });assert.equal(rescans,1)
  await assert.rejects(f.scanner.withDeferredWatchEvents(async()=>{notify(f.copy);throw Error('generated failure')}),/generated failure/);assert.equal(rescans,2)
  await f.scanner.withDeferredWatchEvents(async()=>{notify(f.copy);await f.scanner.fullScan()});assert.equal(rescans,2)
  notify(f.copy);await f.scanner.stop();assert.equal(rescans,3)
 }finally{await f.close()}
})

test('approved photos sharing an exact export complete together without retrying the shared file',async()=>{
 const f=await fixture();try{
  const second=path.join(f.hq,'second.jpeg');await writeFile(second,Buffer.concat([await readFile(f.source),Buffer.from('different metadata')]));await f.scanner.fullScan()
  const row=f.db.connection.prepare('SELECT a.asset_id,a.revision FROM assets a JOIN resources r ON a.asset_id=r.asset_id WHERE r.source_path=?').get(second)
  const first=f.db.connection.prepare('SELECT revision FROM assets WHERE asset_id=?').get(f.intent.assetId)
  const intents=[{...f.intent,revision:Number(first.revision)},{id:randomUUID(),assetId:String(row.asset_id),revision:Number(row.revision)}]
  await sync(f.queue,'phone',intents);assert.ok(f.queue.list().every(item=>item.count===2));await f.queue.approveMany(intents.map(item=>item.id))
  const ack=await f.queue.sync('phone',intents);await sync(f.queue,'phone',intents.map(item=>({...item,approval:ack.find(row=>row.id===item.id)!.approval!})))
  assert.ok(f.queue.list().every(item=>item.state==='recycled'));assert.equal(f.moved.length,3);assert.equal(new Set(f.moved).size,3)
 }finally{await f.close()}
})

test('closing during filesystem preparation preserves a restartable intention instead of reporting changed media',async()=>{
 const f=await fixture();let stopping:Promise<void>|undefined,queue:DeletionQueue
 queue=new DeletionQueue(f.db,()=>{stopping??=queue.stop();return f.scanner.getScanRoots()},async()=>{},async()=>{throw Error('must not recycle')},()=>100000)
 try{
  await queue.sync('phone',[f.intent]);await queue.idle();await stopping;assert.equal(queue.list()[0]?.state,'preparing');assert.equal(f.moved.length,0)
 }finally{await queue.stop();await f.close()}
})
test('changed file, unavailable roots, stale phone, and desktop rejection never recycle',async()=>{
 const f=await fixture();try{await sync(f.queue,'phone',[f.intent]);f.advance();await assert.rejects(f.queue.decide(f.intent.id,true),/phone_offline/)
  await sync(f.queue,'phone',[f.intent]);await f.queue.decide(f.intent.id,true);const ack=await sync(f.queue,'phone',[f.intent]);await writeFile(f.source,'replacement')
  await sync(f.queue,'phone',[{...f.intent,approval:ack[0]!.approval!}]);assert.equal(f.queue.list()[0]?.state,'changed');assert.equal(f.moved.length,0)
  await f.scanner.fullScan();const asset=f.db.connection.prepare('SELECT revision FROM assets WHERE asset_id=?').get(f.intent.assetId)
  const another={...f.intent,id:randomUUID(),revision:Number(asset.revision)};await sync(f.queue,'phone',[another]);await f.queue.decide(another.id,false);assert.equal(f.queue.list().find(x=>x.id===another.id)?.state,'rejected');assert.equal(f.moved.length,0)
 }finally{await f.close()}
})
test('recycle failures are explicit and never retried, restarted approval needs another desktop confirmation',async()=>{
 const f=await fixture();try{
  const queue=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},async()=>{throw Error('unsupported')})
  await sync(queue,'phone',[f.intent]);await queue.decide(f.intent.id,true)
  const restarted=new DeletionQueue(f.db,()=>f.scanner.getScanRoots(),async()=>{},async()=>{throw Error('unsupported')});assert.equal(restarted.list()[0]?.state,'pending')
  await sync(restarted,'phone',[f.intent]);await restarted.decide(f.intent.id,true);const ack=await sync(restarted,'phone',[f.intent]);await sync(restarted,'phone',[{...f.intent,approval:ack[0]!.approval!}]);assert.equal(restarted.list()[0]?.state,'failed');assert.ok(await readFile(f.source));assert.equal(f.moved.length,0)
 }finally{await f.close()}
})
test('phone authentication and loopback CSRF boundaries separate submission from approval',async()=>{
 const f=await fixture();const mobile=new LocalSyncServer(f.db,{host:'127.0.0.1',port:0,mdns:false,deletions:f.queue})
 const desktop=createDesktopControlServer({deletions:f.queue,getStatus:()=>new DesktopStatusService(f.db).getStatus({host:'127.0.0.1',port:28080}),createPairingUri:()=>'',qrSvg:async()=>''})
 try{
  const address=await mobile.start();await new Promise<void>(resolve=>desktop.listen(0,'127.0.0.1',resolve));const da=desktop.address();assert.ok(da&&typeof da!=='string')
  const base=`http://127.0.0.1:${address.port}`,local=`http://127.0.0.1:${da.port}`
  assert.equal((await fetch(base+'/v1/organizer/sync',{method:'POST',body:'{}'})).status,401)
  assert.equal((await fetch(local+'/api/organizer')).status,403)
  const pair=new PairingService(f.db),keys=generateKeyPairSync('ed25519'),qr=pair.createQrPayload({host:'127.0.0.1',port:address.port,tlsFingerprintSha256:'00'.repeat(32)})
  pair.pair({pairingToken:qr.pairingToken,device:{deviceId:'phone',deviceName:'test',platform:'android',appVersion:'test',publicKey:keys.publicKey.export({format:'pem',type:'spki'}).toString()}},'PC')
  const body=JSON.stringify({items:[f.intent]}),stamp=String(Date.now()),nonce=randomUUID(),route='/v1/organizer/sync'
  const signature=sign(null,Buffer.from(['POST',route,stamp,nonce,createHash('sha256').update(body).digest('hex')].join('\n')),keys.privateKey).toString('base64url')
  const response=await fetch(base+route,{method:'POST',body,headers:{'x-nikkisync-device-id':'phone','x-nikkisync-timestamp':stamp,'x-nikkisync-nonce':nonce,'x-nikkisync-signature':signature}});assert.equal(response.status,200);assert.equal(f.moved.length,0)
  await f.queue.idle()
  assert.equal((await fetch(base+'/api/organizer/decide',{method:'POST',body:JSON.stringify({id:f.intent.id,approve:true})})).status,401)
  assert.equal((await fetch(base+'/api/organizer/approve-many',{method:'POST',body:JSON.stringify({ids:[f.intent.id]})})).status,401)
  const html=await (await fetch(local)).text(),token=html.match(/name="nikkisync-desktop-token" content="([^"]+)"/)?.[1];assert.ok(token)
  const headers={'content-type':'application/json','x-nikkisync-desktop-token':token!},bulk=JSON.stringify({ids:[f.intent.id]})
  assert.equal((await fetch(local+'/api/organizer/approve-many',{method:'POST',body:bulk})).status,403)
  assert.equal((await fetch(local+'/api/organizer/approve-many',{method:'POST',body:bulk,headers:{...headers,origin:'https://other.example'}})).status,403)
  assert.equal((await fetch(local+'/api/organizer/approve-many',{method:'POST',body:bulk,headers:{...headers,'sec-fetch-site':'cross-site'}})).status,403)
  const foreignHost=await new Promise<number|undefined>((resolve,reject)=>{const request=http.request(local+'/api/organizer/approve-many',{method:'POST',headers:{...headers,host:'other.example'}},response=>{response.resume();response.on('end',()=>resolve(response.statusCode))});request.on('error',reject);request.end(bulk)})
  assert.equal(foreignHost,403)
  assert.equal((await fetch(local+'/api/organizer/approve-many',{method:'POST',body:' '.repeat(40961),headers})).status,413)
  assert.equal((await fetch(local+'/api/organizer/approve-many',{method:'POST',body:'{"ids":[]}',headers})).status,409)
  const approved=await fetch(local+'/api/organizer/approve-many',{method:'POST',body:bulk,headers});assert.equal(approved.status,200)
  assert.equal((await approved.json() as {approved:number}).approved,1);assert.equal(f.queue.list()[0]?.state,'confirming');assert.equal(f.moved.length,0)
 }finally{await mobile.stop();await new Promise<void>(resolve=>desktop.close(()=>resolve()));await f.close()}
})
