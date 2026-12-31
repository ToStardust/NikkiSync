import assert from 'node:assert/strict'
import test from 'node:test'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {AssetRepository,ChangeJournalRepository,SyncReadRepository} from '@nikkisync/database'
import {RemoteFileProvider} from '../../apps/pc-companion/dist/src/remote/RemoteFileProvider.js'
import {countQueries,withSyncAlbum} from './sync-fixture.mjs'
import {createIndexedPreviewSource} from '../wechat-gallery/source.mjs'

const id=i=>'asset_'+String(i).padStart(8,'0')
const resource=i=>'resource_'+String(i).padStart(8,'0')
const read=async(get,route)=>JSON.parse(await get(route))

// Drive the actual broadcaster without a timer. The signed socket test covers framing.
async function scopedFeed({server,db,get},selection=['100']){
  server.accounts.sourceGroups()
  server.accounts.setSelection(selection)
  const initial=(await read(get,'/v1/assets?limit=1')).libraryRevision
  const events=[]
  server.sockets.broadcast=event=>events.push(event)
  server.lastBroadcastRevision=initial
  const poll=()=>{server.broadcastJournal();return events.splice(0)}
  return {initial,poll,journal:new ChangeJournalRepository(db),assets:new AssetRepository(db),
    feed:after=>read(get,'/v1/changes?after='+after)}
}

test('scoped journal filters hidden updates and tombstones on HTTP and WS without resetting or replaying',async()=>{
  await withSyncAlbum(6,async fixture=>{
    const {initial,poll,journal,assets,feed}=await scopedFeed(fixture)
    const {get,server}=fixture
    await get('/v1/changes?after='+initial,401,false)
    await get('/v1/assets/'+id(1),404)
    journal.record('asset.created',id(1))
    journal.record('asset.updated',id(1),{metadata:true})
    const hidden=assets.softDelete(id(1))
    assert.deepEqual(await feed(initial),{changes:[],libraryRevision:hidden,fullResyncRequired:false})
    assert.deepEqual(poll(),[])
    assert.equal(server.lastBroadcastRevision,hidden)
    const seq=journal.record('asset.updated',id(0))
    assets.softDelete(id(2))
    const end=assets.softDelete(id(3))
    const delta=await feed(initial)
    assert.equal(delta.fullResyncRequired,false)
    assert.deepEqual(delta.changes.map(c=>[c.assetId,c.type,c.revision]),[[id(0),'asset.updated',seq],[id(3),'asset.deleted',end]])
    assert.deepEqual(poll(),delta.changes.map(({type,...rest})=>({event:type,...rest})))
    assert.deepEqual(poll(),[])
    assert.deepEqual(await feed(end),{changes:[],libraryRevision:end,fullResyncRequired:false})
  })
})

test('scoped WS drains a hidden prefix and legacy v1 pagination reaches the visible suffix exactly once',async()=>{
  await withSyncAlbum(3,async fixture=>{
    const {initial,poll,journal,feed}=await scopedFeed(fixture)
    fixture.db.transaction(()=>{
      for(let i=0;i<1000;i++)journal.record('asset.updated',id(1))
      for(let i=0;i<1001;i++)journal.record('asset.updated',id(0))
      journal.record('asset.updated',id(2))
    })
    const first=await feed(initial)
    assert.equal(first.changes[0].revision,initial+1001)
    assert.equal(first.changes.length,1000)
    assert.equal(first.libraryRevision,initial+2002,'v1 libraryRevision is the global head, even on a full page')
    const remaining=await feed(first.changes.at(-1).revision)
    assert.deepEqual(remaining.changes.map(c=>c.revision),[initial+2001])
    assert.equal(remaining.libraryRevision,initial+2002)
    assert.deepEqual(await feed(remaining.changes.at(-1).revision),{
      changes:[],libraryRevision:first.libraryRevision,fullResyncRequired:false})
    const events=[...poll(),...poll(),...poll(),...poll()]
    assert.deepEqual(events.map(c=>c.revision),Array.from({length:1001},(_,i)=>initial+1001+i))
    assert.equal(fixture.server.lastBroadcastRevision,initial+2002)
  })
})

test('scoped journal fences pending events on shrink, no sharing and re-enable, then resumes from a fresh list',async()=>{
  await withSyncAlbum(3,async fixture=>{
    const {server,get}=fixture
    const {initial,poll,journal,feed}=await scopedFeed(fixture,null)
    let cursor=initial
    for(const selection of [['101'],[],null]){
      journal.record('asset.updated',id(0))
      server.accounts.setSelection(selection)
      const latest=journal.record('asset.updated',id(1))
      const reset={changes:[],fullResyncRequired:true,libraryRevision:latest}
      assert.deepEqual(await feed(cursor),reset)
      const [hint,...rest]=poll()
      assert.deepEqual(Object.keys(hint).sort(),['changedAssets','event','occurredAt','revision'])
      assert.equal(hint.event,'library.rescan.completed')
      assert.equal(hint.revision,latest)
      assert.deepEqual([...rest,...poll()],[])
      const page=await read(get,'/v1/assets')
      assert.deepEqual(page.items.map(c=>c.assetId),selection===null?[id(0),id(1),id(2)]:selection.length?[id(1)]:[])
      cursor=page.libraryRevision
      server.accounts.setSelection(selection)
      assert.deepEqual(await feed(cursor),{changes:[],libraryRevision:cursor,fullResyncRequired:false})
    }
  })
})

test('scoped unknown ownership, moved UID and journal holes request one ID-free rebuild',async()=>{
  await withSyncAlbum(6,async fixture=>{
    const {initial,poll,journal,assets,feed}=await scopedFeed(fixture)
    let cursor=initial
    async function reset(){
      const latest=journal.currentRevision()
      assert.deepEqual(await feed(cursor),{changes:[],libraryRevision:latest,fullResyncRequired:true})
      assert.deepEqual(poll().map(e=>[e.event,e.revision,e.assetId]),[['library.rescan.completed',latest,undefined]])
      cursor=(await read(fixture.get,'/v1/assets')).libraryRevision
      assert.equal((await feed(cursor)).fullResyncRequired,false)
      assert.deepEqual(poll(),[])
    }
    assets.softDelete(id(3));assets.hardDelete(id(3))
    await reset()
    assets.reconcile({assetId:id(0),uid:'101',assetType:'photo',discoveredAt:'2026',resources:[]})
    await reset()
    journal.record('asset.updated',id(1))
    const lost=journal.record('asset.deleted',id(4))
    journal.record('asset.updated',id(2))
    fixture.db.connection.prepare('DELETE FROM change_journal WHERE revision=?').run(lost)
    await reset()
    assert.equal((await feed(cursor+1)).fullResyncRequired,true)
  })
})

test('scoped reconnect skips hidden edits, falls back for an old move and never reveals a transferred LIVE ID',async()=>{
  const root={id:'extra',path:'X:/Special',mode:'images',source:'spinning_momo'}
  await withSyncAlbum(3,async fixture=>{
    const {initial,journal,assets,poll,feed}=await scopedFeed(fixture)
    const {db,get}=fixture
    assets.reconcile({assetId:id(1),uid:'101',assetType:'photo',discoveredAt:'2026',metadata:{tag:true},resources:[]})
    assert.deepEqual(await feed(initial),{changes:[],libraryRevision:journal.currentRevision(),fullResyncRequired:false})
    assert.deepEqual(poll(),[])
    const legacy=journal.record('asset.updated',id(1),{resourceCount:1,assetType:'photo'})
    assert.deepEqual(await feed(initial),{changes:[],libraryRevision:legacy,fullResyncRequired:true})
    assert.deepEqual(poll().map(e=>e.assetId),[undefined])
    const cursor=(await read(get,'/v1/assets')).libraryRevision
    const assetId=id(0)
    assets.reconcile({assetId,uid:'100',assetType:'photo',discoveredAt:'2026',resources:[
      {resourceId:resource(0),assetId,role:'source_primary',fileName:'file.jpg',sourcePath:'X:/Special/file.jpg',
        pathKey:'x:/special/file.jpg',mimeType:'image/jpeg',fileExt:'.jpg',sizeBytes:16,sha256:'a'.repeat(64),isDerived:false}
    ]})
    assert.equal((await feed(cursor)).fullResyncRequired,true)
    assert.deepEqual(poll().map(e=>e.assetId),[undefined])
    await get('/v1/assets/'+assetId,404)
    const hidden=(await read(get,'/v1/assets')).libraryRevision
    journal.record('asset.updated',assetId)
    db.connection.prepare('DELETE FROM resources WHERE asset_id=?').run(assetId)
    const moved=journal.record('asset.deleted',assetId,{reason:'obsolete_motion_association'})
    db.connection.prepare("UPDATE assets SET asset_state='deleted',revision=? WHERE asset_id=?").run(moved,assetId)
    assert.deepEqual(await feed(hidden),{changes:[],libraryRevision:moved,fullResyncRequired:true})
    assert.deepEqual(poll().map(e=>e.assetId),[undefined])
    assert.deepEqual(await feed(moved),{changes:[],libraryRevision:moved,fullResyncRequired:false})
  },{accountSourceDirectories:()=>[root]})
})

test('scoped journal honors source roots and unknown UID, including source changes while disconnected',async()=>{
  let roots=[{id:'extra',path:'X:/NikkiSyncSyntheticOnly',mode:'images',source:'spinning_momo'}]
  await withSyncAlbum(3,async fixture=>{
    fixture.db.connection.exec("UPDATE assets SET uid=NULL WHERE asset_id='asset_00000001'; UPDATE resources SET path_key=replace(path_key,char(92),'/')")
    const {initial,journal,poll,feed}=await scopedFeed(fixture,['','100'])
    journal.record('asset.updated',id(1))
    assert.deepEqual(poll(),[])
    assert.deepEqual((await feed(initial)).changes,[])
    roots=[]
    const reset=await feed(initial)
    assert.equal(reset.fullResyncRequired,true)
    assert.equal(reset.libraryRevision,journal.currentRevision())
    assert.deepEqual(poll().map(e=>e.event),['library.rescan.completed'])
    journal.record('asset.updated',id(1))
    journal.record('asset.updated',id(2))
    assert.deepEqual((await feed(reset.libraryRevision)).changes.map(c=>c.assetId),[id(1)])
    assert.deepEqual(poll().map(e=>e.assetId),[id(1)])
  },{accountSourceDirectories:()=>roots})
})

async function usingMode(mode,work){
  const old=process.env.NIKKISYNC_BATCH_RESOURCES
  try{process.env.NIKKISYNC_BATCH_RESOURCES=mode;return await work()}
  finally{if(old===undefined)delete process.env.NIKKISYNC_BATCH_RESOURCES;else process.env.NIKKISYNC_BATCH_RESOURCES=old}
}

function mixedResources(db){
  const insert=db.connection.prepare("INSERT INTO resources(resource_id,asset_id,role,file_name,source_path,path_key,mime_type,file_ext,size_bytes,sha256,created_at,updated_at,stable_state) VALUES(?,?,?,?,?,?,?, ?, 1024,?,'2026','2026',?)")
  const add=(i,name,role,state='stable')=>{
    const ext=role==='source_motion'?'mp4':'jpg',file='fixture/'+name+'.'+ext
    insert.run(name,id(i),role,name,file,file,ext==='jpg'?'image/jpeg':'video/mp4','.'+ext,'b'.repeat(64),state)
  }
  // Insert in reverse order so a missing resource_id tie-breaker is observable.
  add(0,'hq-z','source_high_quality');add(0,'hq-a','source_high_quality')
  add(0,'thumb','derived_thumbnail');add(0,'preview','derived_preview')
  add(1,'motion','source_motion');add(2,'writing','source_high_quality','writing')
  db.connection.exec("UPDATE assets SET asset_type='motion_photo' WHERE asset_id='asset_00000001';"+
    "UPDATE assets SET captured_at=NULL WHERE asset_id IN ('asset_00000002','asset_00000499');"+
    "UPDATE assets SET asset_state='deleted' WHERE asset_id='asset_00000003';"+
    "UPDATE assets SET asset_state='missing' WHERE asset_id='asset_00000004';"+
    "UPDATE assets SET asset_type='video' WHERE asset_id='asset_00000005';"+
    "UPDATE resources SET role='source_motion',mime_type='video/mp4',file_ext='.mp4' WHERE asset_id='asset_00000005';"+
    "UPDATE assets SET uid=NULL WHERE asset_id='asset_00000006';"+
    "UPDATE resources SET asset_id='asset_00000008',role='source_low_quality' WHERE asset_id='asset_00000007'")
}

test('asset listing executes one resource query for the visible 500, excluding lookahead and empty pages',async()=>{
  await withSyncAlbum(501,async({db,get})=>{
    let first
    const counts=await countQueries(db,async()=>{first=await read(get,'/v1/assets?limit=500')})
    assert.equal(first.items.length,500)
    assert.equal(counts.resources,1)
    assert.equal(counts.assetChecks,0)
    assert.ok(counts.selects<=6)
    const next=await read(get,'/v1/assets?limit=500&cursor='+encodeURIComponent(first.nextCursor))
    assert.deepEqual(next.items.map(row=>row.assetId),[id(500)])
    assert.equal(next.nextCursor,undefined)
    assert.equal((await countQueries(db,()=>get('/v1/assets?afterRevision=501'))).resources,0)
    await get('/v1/assets',401,false)
    await get('/v1/assets?limit=501',400)
    await get('/v1/assets?cursor=bad',400)
  })
})

test('scoped batch reads recheck arbitrary IDs, bind parameters, deduplicate and bound each statement',async()=>{
  await withSyncAlbum(1001,async({db})=>{
    mixedResources(db)
    let allowed
    const group={key:'source:spinning_momo',pathPrefixes:['fixture']}
    const repo=new SyncReadRepository(db,()=>allowed,()=>[group])
    const ids=Array.from({length:1001},(_,i)=>id(i))
    const counts=await countQueries(db,async()=>{
      const rows=repo.listResourcesForAssets([...ids,...ids])
      assert.equal(rows.size,1000)
      for(const index of [0,2,7,8,499,500,999,1000])assert.deepEqual(rows.get(id(index))??[],repo.listResources(id(index)))
    })
    assert.equal(counts.resources,3+8)
    assert.equal((await countQueries(db,()=>repo.listResourcesForAssets([]))).selects,0)
    for(allowed of [[],['100'],[''],['source:spinning_momo'],['101','source:spinning_momo'],undefined]){
      const requested=[id(0),id(1),id(2),id(3),id(6),id(7),id(8),"x') OR 1=1 --"]
      const rows=repo.listResourcesForAssets(requested)
      for(const key of requested)assert.deepEqual(rows.get(key)??[],repo.listResources(key))
      assert.ok([...rows.keys()].every(key=>requested.includes(key)))
    }
    allowed=['100']
    assert.deepEqual([...repo.listResourcesForAssets([id(0),id(1),id(9)]).keys()],[id(9)])
    allowed=[]
    assert.equal(repo.listResourcesForAssets([id(9)]).size,0)
  })
})

async function responses(mode){
  return usingMode(mode,()=>withSyncAlbum(504,async({db,get,server})=>{
    mixedResources(db)
    const out=[]
    async function page(route){
      const body=await get(route)
      out.push(body)
      return JSON.parse(body)
    }
    const legacy=await page('/v1/assets')
    assert.equal(legacy.items.length,100)
    const full=await page('/v1/assets?limit=500')
    const tail=await page('/v1/assets?limit=500&cursor='+encodeURIComponent(full.nextCursor))
    assert.deepEqual([...full.items,...tail.items].map(item=>item.assetId),Array.from({length:504},(_,i)=>id(i)).filter(key=>key!==id(3)))
    assert.equal(full.items[0].fullPreviewResourceId,'hq-a')
    assert.equal(full.items[0].previewResourceId,'preview')
    assert.equal(full.items[0].thumbnailResourceId,'thumb')
    assert.equal(full.items[1].hasMotion,true)
    assert.equal(full.items.find(row=>row.assetId===id(7)).mediaFingerprint,undefined)
    for(const options of ['limit=1','type=photo','type=motion_photo','type=video','includeDeleted=true','afterRevision=500','afterRevision=504']){
      await page('/v1/assets?'+options)
    }
    await page('/v1/assets/'+id(0))
    server.accounts.setSelection(['101'])
    const restricted=await page('/v1/assets?cursor='+encodeURIComponent(legacy.nextCursor))
    assert.ok(restricted.items.length&&restricted.items.every(row=>row.uid==='101'))
    await get('/v1/assets/'+id(0),404)
    await get('/v1/assets/'+id(0)+'/resources/'+resource(0),404)
    assert.equal((await page('/v1/changes?after=504')).fullResyncRequired,true)
    server.accounts.setSelection([])
    assert.deepEqual((await page('/v1/assets?includeDeleted=true')).items,[])
    server.accounts.setSelection(null)
    const journal=new ChangeJournalRepository(db),before=journal.currentRevision()
    db.transaction(()=>{
      for(let i=0;i<1001;i++)journal.record('asset.updated',id(i%504),undefined,'2026-01-01T00:00:00Z')
    })
    const updates=await page('/v1/changes?after='+before)
    assert.equal(updates.changes.length,1000)
    assert.equal(updates.libraryRevision,before+1001)
    const final=await page('/v1/changes?after='+updates.changes.at(-1).revision)
    assert.equal(final.changes.length,1)
    assert.equal(final.changes[0].revision,before+1001)
    return out
  }))
}

test('legacy and current signed clients receive byte-identical summaries, cursors, details and journal boundaries',async()=>{
  const expected=await responses('0'),actual=await responses('1')
  assert.equal(actual.length,expected.length)
  for(const [i,bytes] of actual.entries())assert.ok(bytes.equals(expected[i]),'response '+i)
})

test('a cursor created before a mode switch resumes inside a tied timestamp in both directions',async()=>{
  for(const [from,to] of [['0','1'],['1','0']]){
    const cursor=await usingMode(from,()=>withSyncAlbum(503,async({get})=>{
      const first=await read(get,'/v1/assets?limit=500')
      assert.equal(first.items.at(-1).assetId,id(499))
      return first.nextCursor
    }))
    await usingMode(to,()=>withSyncAlbum(503,async({get})=>{
      const last=await read(get,'/v1/assets?limit=500&cursor='+encodeURIComponent(cursor))
      assert.deepEqual(last.items.map(item=>item.assetId),[id(500),id(501),id(502)])
      assert.equal(last.nextCursor,undefined)
    }))
  }
})

test('a full page with 200 account choices and 16 source roots still uses one bounded resource query',async()=>{
  const roots=Array.from({length:16},(_,i)=>({id:'dir_'+i,path:join(process.cwd(),'out','fixture-root-'+i),mode:'images',source:'spinning_momo'}))
  await withSyncAlbum(500,async({db,server,get})=>{
    server.accounts.setSelection([...Array.from({length:199},(_,i)=>String(100+i)),'source:spinning_momo'])
    const counts=await countQueries(db,async()=>{
      const page=await read(get,'/v1/assets?limit=500')
      assert.equal(page.items.length,500)
      assert.equal(page.nextCursor,undefined)
    })
    assert.equal(counts.resources,1)
    assert.equal(counts.assetChecks,0)
  },{accountSourceDirectories:()=>roots})
})

test('the Windows Mini Program index batches each media type and rechecks accounts after asynchronous file checks',async()=>{
  await withSyncAlbum(63,async({db,dir})=>{
    db.connection.exec("UPDATE assets SET asset_type='motion_photo' WHERE asset_id='asset_00000001';"+
      "UPDATE assets SET asset_type='video' WHERE asset_id='asset_00000002';"+
      "UPDATE resources SET role='source_motion',mime_type='video/mp4',file_ext='.mp4' WHERE asset_id='asset_00000002';"+
      "INSERT INTO resources(resource_id,asset_id,role,file_name,source_path,path_key,mime_type,file_ext,size_bytes,sha256,created_at,updated_at) "+
      "VALUES('pair','asset_00000001','source_motion','live.mp4','pair','pair','video/mp4','.mp4',16,zeroblob(64),'2026','2026')")
    const update=db.connection.prepare('UPDATE resources SET source_path=?,path_key=?,sha256=?,size_bytes=? WHERE resource_id=?')
    for(const [index,row] of db.connection.prepare('SELECT * FROM resources').all().entries()){
      const file=join(dir,row.resource_id+row.file_ext),bytes=Buffer.alloc(20,index)
      writeFileSync(file,bytes)
      update.run(file,file.toLowerCase(),createHash('sha256').update(bytes).digest('hex'),bytes.length,row.resource_id)
    }
    let allowed,armed=false,source
    const reads=new SyncReadRepository(db,()=>{
      if(armed){armed=false;queueMicrotask(()=>{allowed=[]})}
      return allowed
    })
    const counts=await countQueries(db,async()=>{source=await createIndexedPreviewSource(db,[dir],{reads})})
    assert.equal(source.count,63)
    const initial=source.list(0)
    assert.ok(initial.items.some(row=>row.live)&&initial.items.some(row=>row.video))
    const projection=gallery=>{
      const items=[]
      for(let offset=0;offset!==null;){
        const page=gallery.list(offset)
        for(const {id,...item} of page.items)items.push({...item,...gallery.deletionTarget(id)})
        offset=page.next
      }
      return items
    }
    const single=await usingMode('0',()=>createIndexedPreviewSource(db,[dir]))
    assert.deepEqual(projection(source),projection(single))
    await source.refresh()
    assert.deepEqual(source.list(0),initial)
    armed=true
    await source.refresh()
    assert.equal(source.count,0,'a selection revoked during realpath must be absent from the new snapshot')
    allowed=['100']
    await source.refresh()
    assert.equal(source.count,21)
    assert.ok(counts.resources<=5,JSON.stringify(counts))
    assert.equal(counts.assetChecks,0)
    allowed=undefined
    const refresh=source.refresh()
    // The first page has already been read. Invalidate two entries while it awaits realpath.
    db.connection.prepare("UPDATE assets SET asset_state='missing' WHERE asset_id=?").run(id(0))
    db.connection.prepare('UPDATE resources SET sha256=? WHERE asset_id=?').run('d'.repeat(64),id(3))
    await refresh
    const ids=projection(source).map(item=>item.assetId)
    assert.equal(ids.length,61)
    assert.ok(!ids.includes(id(0))&&!ids.includes(id(3)))
  })
})

test('remote photo picker batches one page without exposing local fields or widening eligible roles',async()=>{
  await withSyncAlbum(205,async({db})=>{
    mixedResources(db)
    let allowed=['100','102']
    const provider=new RemoteFileProvider(db,new SyncReadRepository(db,()=>allowed))
    let page
    const counts=await countQueries(db,()=>{page=provider.listPhotos()})
    assert.equal(page.items[0].resourceId,'hq-a')
    assert.equal(page.items[0].previewResourceId,'hq-a')
    assert.equal(page.items[1].resourceId,resource(2))
    assert.ok(page.items.every(row=>!('sourcePath' in row)&&!('sha256' in row)&&Number(row.assetId.slice(6))%3!==1))
    assert.ok(page.nextCursor)
    assert.equal(counts.resources,1)
    assert.equal(counts.assetChecks,0)
    allowed=[]
    assert.deepEqual(provider.listPhotos(page.nextCursor).items,[])
    assert.equal(provider.getPhoto('hq-a'),undefined)
  })
})
