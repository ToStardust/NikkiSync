// Run after npm run build. Each child owns one temporary three-account database.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {gunzipSync} from 'node:zlib'
import {AssetRepository,ChangeJournalRepository} from '@nikkisync/database'
import {withSyncAlbum} from './sync-fixture.mjs'

const size=Number(process.argv[2]),mode=process.argv[3]
assert([500,20000,50000].includes(size))
const id=i=>'asset_'+String(i).padStart(8,'0')
const round=n=>Math.round(n*100)/100
const expectedIDs=[id(size),id(size-1),id(size/2)]
const modes=['full','delta']

async function measure({db,wire}){
  const headers={'accept-encoding':'gzip'}
  let bytes=0,decoded=0,requests=0
  async function read(path){
    const response=await wire(path,headers)
    assert.equal(response.status,200)
    assert.equal(Number(response.headers['content-length']),response.bytes.length)
    const data=response.headers['content-encoding']==='gzip'?gunzipSync(response.bytes):response.bytes
    bytes+=response.bytes.length;decoded+=data.length;requests++
    return JSON.parse(data)
  }
  // The client has already synchronized through size. Establish the connection before the edit.
  assert.equal((await read('/v1/assets?limit=1')).libraryRevision,size)
  assert.deepEqual((await read('/v1/changes?after='+size)).changes,[])
  const assets=new AssetRepository(db),journal=new ChangeJournalRepository(db)
  const added=id(size),file='X:/NikkiSyncSyntheticOnly/new.jpg'
  assets.reconcile({assetId:added,assetType:'photo',uid:'100',assetState:'ready',createdAt:'2026-12-01T00:00:00Z',
    capturedAt:'2026-12-01T00:00:00Z',discoveredAt:'2026-12-01T00:00:00Z',
    resources:[{resourceId:'resource_new',assetId:added,role:'source_primary',fileName:'new.jpg',sourcePath:file,pathKey:file.toLowerCase(),
      mimeType:'image/jpeg',fileExt:'.jpg',sizeBytes:1048576,sha256:'c'.repeat(64),width:1920,height:1080,isDerived:false}]})
  db.transaction(()=>{
    const revision=journal.record('asset.updated',id(size-1),{metadata:true},'2026-12-01T00:00:01Z')
    db.connection.prepare("UPDATE assets SET revision=?,captured_at='2026-11-01T00:00:00Z' WHERE asset_id=?").run(revision,id(size-1))
  })
  assets.softDelete(id(size/2),'2026-12-01T00:00:02Z')
  const full=async visit=>{
    let cursor
    do{
      const page=await read('/v1/assets?limit=500'+(cursor?'&cursor='+encodeURIComponent(cursor):''))
      assert.equal(page.libraryRevision,size+3)
      if(visit)visit(page.items)
      cursor=page.nextCursor
    }while(cursor)
  }
  const run=async()=>{
    requests=bytes=decoded=0
    const feed=await read('/v1/changes?after='+size)
    assert.equal(feed.libraryRevision,size+3);assert.equal(feed.fullResyncRequired,false)
    assert.deepEqual(feed.changes.map(c=>c.assetId),expectedIDs)
    if(mode==='full'){await full();return}
    const page=await read('/v1/assets?limit=4&afterRevision='+size+'&includeDeleted=true')
    assert.equal(page.nextCursor,undefined);assert.equal(page.libraryRevision,feed.libraryRevision)
    assert.deepEqual(page.items.map(row=>row.assetId),expectedIDs)
    assert.equal(page.items[2].state,'deleted')
    for(let i=0;i<3;i++)assert.equal(page.items[i].revision,feed.changes[i].revision)
    return page.items
  }
  const startRSSKiB=Math.round(process.memoryUsage().rss/1024)
  const passes=mode==='delta'||size===500?20:1
  let firstPeakKiB,patch,result
  const cpuStart=process.cpuUsage(),start=performance.now()
  for(let i=0;i<passes;i++){
    patch=await run()
    if(!i){firstPeakKiB=process.resourceUsage().maxRSS;result={requests,bytes,decoded}}
    else assert.deepEqual({requests,bytes,decoded},result)
  }
  const ms=round((performance.now()-start)/passes),cpu=process.cpuUsage(cpuStart)
  // Validate every row against an independent full refresh outside the measured interval.
  const hash=createHash('sha256')
  let position=0
  await full(items=>{
    hash.update(JSON.stringify(items))
    for(const item of items){
      const old=position-2
      const number=position<2?size-position:old+(old>=size/2?1:0)
      assert.equal(item.assetId,id(number))
      assert.equal(item.revision,position<2?size+position+1:number+1)
      if(patch&&position<2)assert.deepEqual(item,patch[position])
      position++
    }
  })
  assert.equal(position,size)
  return {...result,passes,ms,cpuMs:round((cpu.user+cpu.system)/1000/passes),startRSSKiB,firstPeakKiB,sha256:hash.digest('hex')}
}

if(mode==='--compare'){
  const runs=Number(process.argv[4]??3)
  assert(Number.isInteger(runs)&&runs>=1&&runs<=10)
  const samples={full:[],delta:[]}
  let digest
  for(let i=0;i<runs;i++)for(const variant of i%2?[...modes].reverse():modes){
    const proc=spawnSync(process.execPath,[fileURLToPath(import.meta.url),String(size),variant],{
      windowsHide:true,encoding:'utf8',env:{...process.env,NIKKISYNC_SYNC_GZIP:'1',NIKKISYNC_BATCH_RESOURCES:'1'}
    })
    assert.equal(proc.status,0,proc.stderr)
    const {sha256,...metrics}=JSON.parse(proc.stdout)
    digest??=sha256
    assert.equal(sha256,digest)
    assert.equal(metrics.requests,variant==='full'?1+size/500:2)
    samples[variant].push(metrics)
  }
  console.log(JSON.stringify({size,runtime:process.versions.bun?'Bun '+process.versions.bun:process.version,sha256:digest,samples}))
}else{
  assert(modes.includes(mode))
  console.log(JSON.stringify(await withSyncAlbum(size,measure)))
}
