import assert from 'node:assert/strict'
import test from 'node:test'
import {AssetRepository,SyncReadRepository} from '@nikkisync/database'
import {withSyncAlbum,countQueries} from './sync-fixture.mjs'

const id=i=>'asset_'+String(i).padStart(8,'0')
const delta=(after,limit=4)=>'/v1/assets?limit='+limit+'&afterRevision='+after+'&includeDeleted=true'

test('recent delta seeks the revision index, preserves gallery order and does not change wide queries',async()=>{
  await withSyncAlbum(20000,async({db,get})=>{
    const repo=new SyncReadRepository(db),original=db.connection.prepare
    const plans=[]
    db.connection.prepare=function(sql){
      const stmt=original.call(this,sql)
      if(!/SELECT \* FROM assets\b/.test(sql))return stmt
      return {all:(...args)=>{
        plans.push(original.call(this,'EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail).join(' '))
        return stmt.all(...args)
      }}
    }
    try{
      const recent=repo.listAssets({limit:4,afterRevision:19997,includeDeleted:true})
      assert.deepEqual(recent.map(x=>x.asset_id),[id(19997),id(19998),id(19999)])
      repo.listAssets({limit:500,afterRevision:0})
      repo.listAssets({limit:500})
      assert.match(plans[0],/SEARCH assets USING INDEX idx_assets_revision/)
      assert.ok(plans.slice(1).every(plan=>plan.includes('idx_assets_gallery_order')))
    }finally{db.connection.prepare=original}
    const counts=await countQueries(db,()=>get(delta(19997)))
    assert.equal(counts.resources,1);assert.equal(counts.assetChecks,0)
  })
})

test('signed v1 incremental summaries collapse repeated edits and include only visible tombstones',async()=>{
  await withSyncAlbum(510,async({db,get,server})=>{
    const assets=new AssetRepository(db)
    server.accounts.setSelection(['100'])
    const before=JSON.parse(await get('/v1/assets?limit=500'))
    const added='asset_added',time=before.items[0].capturedAt
    assets.create({assetId:added,uid:'100',assetType:'photo',assetState:'ready',discoveredAt:time,capturedAt:time})
    assets.softDelete(id(1))
    assets.softDelete(id(3))
    assets.reconcile({assetId:id(507),uid:'100',assetType:'photo',capturedAt:time,discoveredAt:time,resources:[]})
    assets.reconcile({assetId:id(507),uid:'100',assetType:'photo',capturedAt:time,discoveredAt:time,metadata:{value:1},resources:[]})
    const events=JSON.parse(await get('/v1/changes?after='+before.libraryRevision))
    const page=JSON.parse(await get(delta(before.libraryRevision)))
    assert.equal(events.fullResyncRequired,false)
    assert.equal(page.libraryRevision,events.libraryRevision)
    assert.equal(page.nextCursor,undefined)
    assert.deepEqual(page.items.map(a=>a.assetId),[id(507),added,id(3)])
    assert.equal(page.items.at(-1).state,'deleted')
    assert.equal(page.items[0].revision,events.changes.at(-1).revision)
    assert.ok(!events.changes.some(c=>c.assetId===id(1)))
    assert.equal(events.changes.length,4)
    const legacy=JSON.parse(await get('/v1/assets?limit=500'))
    assert.deepEqual(legacy.items.slice(0,3).map(a=>a.assetId),[id(0),id(507),added])
    assert.ok(!legacy.items.some(a=>a.assetId===id(3)))
    assert.deepEqual(JSON.parse(await get(delta(page.libraryRevision))).items,[])
    server.accounts.setSelection([])
    assert.deepEqual(JSON.parse(await get(delta(before.libraryRevision))).items,[])
    assert.equal(JSON.parse(await get('/v1/changes?after='+before.libraryRevision)).fullResyncRequired,true)
    await get(delta(before.libraryRevision),401,false)
  })
})
