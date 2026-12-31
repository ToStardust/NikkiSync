import assert from 'node:assert/strict'
import test from 'node:test'
import {gunzipSync} from 'node:zlib'
import {AssetRepository,ChangeJournalRepository,PairingRepository} from '@nikkisync/database'
import {withSyncAlbum} from './sync-fixture.mjs'

const route='/v1/assets?limit=500'
const gzip={'accept-encoding':'gzip'}
const id=i=>'asset_'+String(i).padStart(8,'0')

function read(response,compressed=true){
  const {status,headers,bytes}=response
  assert.equal(status,200)
  assert.equal(headers['cache-control'],'no-store')
  assert.equal(headers['content-type'],'application/json; charset=utf-8')
  assert.equal(headers.vary,'Accept-Encoding')
  assert.equal(Number(headers['content-length']),bytes.length)
  assert.equal(headers['content-encoding'],compressed?'gzip':undefined)
  if(!compressed)return bytes
  const decoded=gunzipSync(bytes)
  assert.ok(decoded.length>bytes.length)
  return decoded
}

test('gzip negotiation preserves signed v1 pages, exact cursor bytes and legacy identity',async()=>{
  await withSyncAlbum(501,async({wire,get})=>{
    const original=await get(route)
    for(const value of [undefined,'identity','br','*','xgzip','gzip;q=0, *;q=1','gzip;q=0.000','gzip;q=2','gzip;q=oops','gzip;q=0.4,identity;q=0.8']){
      const result=await wire(route,value===undefined?{}:{'accept-encoding':value})
      assert.ok(read(result,false).equals(original),String(value))
    }
    for(const value of ['gzip','br, GZIP ; q=0.5','gzip;q=1.000, identity;q=0','deflate, gzip']){
      assert.ok(read(await wire(route,{'accept-encoding':value})).equals(original))
    }
    assert.equal((await wire(route,{'accept-encoding':'gzip;q=0, identity;q=0'})).status,406)
    const cursor=JSON.parse(original).nextCursor
    const tail='/v1/assets?cursor='+encodeURIComponent(cursor)
    assert.ok(read(await wire(tail,gzip),false).equals(await get(tail)))
    assert.ok(read(await wire('/v1/assets',gzip)).equals(await get('/v1/assets')))
    assert.ok(read(await wire(route,{...gzip,range:'bytes=0-15'}),false).equals(original))
    assert.ok(read(await wire('/v1/assets?limit=1',gzip),false).equals(await get('/v1/assets?limit=1')))
    assert.ok(read(await wire('/v1/assets?limit=1',{'accept-encoding':'gzip,identity;q=0'})).equals(await get('/v1/assets?limit=1')))
  })
})

test('gzip skips unusually large pages beyond the Android decoded size limit',async()=>{
  await withSyncAlbum(500,async({wire,db})=>{
    // Virtual paths only. No filesystem lookup is needed to serialize an asset summary.
    db.connection.prepare('UPDATE resources SET source_path=? || file_name').run('X:/'+('fixture/'.repeat(1100)))
    const body=read(await wire(route,gzip),false)
    assert.ok(body.length>8*1024*1024)
    assert.equal(JSON.parse(body).items.length,500)
  })
})

test('gzip is confined to successful authorized list and journal responses',async()=>{
  await withSyncAlbum(500,async({wire,server})=>{
    server.accounts.setSelection(['100'])
    for(const [path,status,signed] of [[route,401,false],['/v1/changes?after=0',401,false],['/v1/assets?limit=501',400,true],
      ['/v1/server',200,false],['/v1/assets/'+id(0),200,true],['/v1/assets/'+id(1),404,true]]){
      const res=await wire(path,gzip,signed)
      assert.equal(res.status,status)
      assert.equal(res.headers['content-encoding'],undefined)
      assert.doesNotThrow(()=>JSON.parse(res.bytes))
    }
  })
})

test('gzip honors sharing and visible deletions across pagination, hidden chunks, resync and reconnect',async()=>{
  await withSyncAlbum(1600,async({wire,server,get,db})=>{
    server.accounts.setSelection(['100'])
    const original=await get(route)
    const first=JSON.parse(read(await wire(route,gzip)))
    assert.deepEqual(first,JSON.parse(original))
    assert.equal(first.items.length,500)
    assert.ok(first.items.every(a=>a.uid==='100'))
    const tail=JSON.parse(read(await wire(route+'&cursor='+encodeURIComponent(first.nextCursor),gzip)))
    assert.deepEqual([...first.items,...tail.items].map(a=>a.assetId),Array.from({length:534},(_,i)=>id(i*3)))
    const path='/v1/changes?after='+first.libraryRevision
    const journal=new ChangeJournalRepository(db),assets=new AssetRepository(db)
    db.transaction(()=>{
      for(let i=0;i<1000;i++)journal.record('asset.updated',id(1))
      for(let i=0;i<200;i++)journal.record('asset.updated',id(i*3))
    })
    assets.softDelete(id(2));assets.softDelete(id(900))
    const changes=read(await wire(path,gzip))
    assert.ok(changes.equals(await get(path)))
    const delta=JSON.parse(changes)
    assert.equal(delta.changes.length,201)
    assert.ok(delta.changes.every(c=>Number(c.assetId.slice(6))%3===0))
    assert.equal(delta.changes.at(-1).type,'asset.deleted')
    const after='/v1/changes?after='+delta.libraryRevision
    assert.deepEqual(JSON.parse(read(await wire(after,gzip),false)).changes,[])
    server.accounts.setSelection([])
    assert.equal(JSON.parse(read(await wire(path,gzip),false)).fullResyncRequired,true)
    assert.deepEqual(JSON.parse(read(await wire(route,gzip),false)).items,[])
  })
})

test('async gzip rechecks access before sending even if compression fails or a phone is revoked',async()=>{
  await withSyncAlbum(500,async({wire,server,db,get})=>{
    const encoder=server.syncJson
    const encode=encoder.compress.bind(encoder)
    encoder.compress=async bytes=>{server.accounts.setSelection(['101']);return encode(bytes)}
    const fresh=await wire(route,gzip)
    assert.ok(read(fresh,false).equals(await get(route)))
    assert.ok(JSON.parse(fresh.bytes).items.every(a=>a.uid==='101'))
    const journal=new ChangeJournalRepository(db),after=journal.currentRevision()
    db.transaction(()=>{for(let i=0;i<200;i++)journal.record('asset.updated',id(1))})
    encoder.compress=async()=>{server.accounts.setSelection([]);throw new Error('fixture failure')}
    const delta=JSON.parse(read(await wire('/v1/changes?after='+after,gzip),false))
    assert.deepEqual(delta,{changes:[],libraryRevision:journal.currentRevision(),fullResyncRequired:true})
    server.accounts.setSelection(null)
    encoder.compress=async bytes=>{new PairingRepository(db).revoke('fixture');return encode(bytes)}
    const denied=await wire(route,gzip)
    assert.equal(denied.status,401)
    assert.equal(denied.headers['content-encoding'],undefined)
    assert.ok(!denied.bytes.includes(id(0)))
  })
})

test('gzip failures, saturation and process rollback fall back to the original bytes',async()=>{
  await withSyncAlbum(500,async({server,wire,get})=>{
    const original=await get(route),encoder=server.syncJson
    encoder.compress=async()=>{throw new Error('fixture failure')}
    assert.ok(read(await wire(route,gzip),false).equals(original))
    assert.equal((await wire(route,{'accept-encoding':'identity;q=0,gzip'})).status,406)
    encoder.compress=async data=>data
    assert.ok(read(await wire(route,gzip),false).equals(original))
    let release,started=0
    const pending=new Promise(resolve=>{release=resolve})
    encoder.compress=async data=>{started++;await pending;return data}
    const busy=[wire(route,gzip),wire(route,gzip)]
    try{
      for(let i=0;i<200&&started<2;i++)await new Promise(resolve=>setTimeout(resolve,10))
      assert.equal(started,2)
      assert.ok(read(await wire(route,gzip),false).equals(original))
      assert.equal(started,2)
    }finally{release();await Promise.all(busy)}
  })
  const old=process.env.NIKKISYNC_SYNC_GZIP
  try{
    process.env.NIKKISYNC_SYNC_GZIP='0'
    await withSyncAlbum(500,async({wire,get})=>assert.ok(read(await wire(route,gzip),false).equals(await get(route))))
  }finally{if(old===undefined)delete process.env.NIKKISYNC_SYNC_GZIP;else process.env.NIKKISYNC_SYNC_GZIP=old}
})
