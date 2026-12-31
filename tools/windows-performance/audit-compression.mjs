// Run after npm run build. Measure individual v1 response bodies in memory only.
import assert from 'node:assert/strict'
import {performance} from 'node:perf_hooks'
import {brotliCompressSync,brotliDecompressSync,constants,gzipSync,gunzipSync} from 'node:zlib'
import {ChangeJournalRepository} from '@nikkisync/database'
import {withSyncAlbum} from './sync-fixture.mjs'

const codecs={
  gzip1:[bytes=>gzipSync(bytes,{level:1}),gunzipSync],
  gzip6:[bytes=>gzipSync(bytes,{level:6}),gunzipSync],
  br4:[bytes=>brotliCompressSync(bytes,{params:{[constants.BROTLI_PARAM_QUALITY]:4}}),brotliDecompressSync]
}
function measure(){
  const results=Object.fromEntries(Object.keys(codecs).map(key=>[key,{bytes:0,ms:[0,0,0]}]))
  let pages=0,raw=0
  return {
    add(bytes){
      pages++
      raw+=bytes.length
      for(const [key,[encode,decode]] of Object.entries(codecs)){
        const result=results[key]
        for(let run=0;run<3;run++){
          const start=performance.now()
          const compressed=encode(bytes)
          result.ms[run]+=performance.now()-start
          if(run===0)result.bytes+=compressed.length
          assert(bytes.equals(decode(compressed)))
        }
      }
    },
    report(name){
      const summary={name,pages,raw}
      for(const [key,{bytes,ms}] of Object.entries(results)){
        summary[key]={bytes,savedPct:+(100*(1-bytes/raw)).toFixed(2),encodeMs:+ms.sort((a,b)=>a-b)[1].toFixed(2)}
      }
      console.log(JSON.stringify(summary))
    }
  }
}

for(const size of [500,20000])await withSyncAlbum(size,async({db,server,get})=>{
  const album=measure()
  let cursor,count=0
  do{
    const bytes=await get('/v1/assets?limit=500'+(cursor?'&cursor='+encodeURIComponent(cursor):''))
    album.add(bytes)
    const page=JSON.parse(bytes)
    count+=page.items.length
    cursor=page.nextCursor
  }while(cursor)
  assert.equal(count,size)
  album.report('album-'+size)
  if(size!==20000)return
  const journal=new ChangeJournalRepository(db)
  function changes(n,index){
    const after=journal.currentRevision()
    db.transaction(()=>{
      for(let i=0;i<n;i++)journal.record('asset.updated','asset_'+String(index(i)).padStart(8,'0'),undefined,
        new Date(Date.UTC(2026,9,1)+i*1000).toISOString())
    })
    return '/v1/changes?after='+after
  }
  const feed=measure(),events=await get(changes(1000,i=>i))
  assert.equal(JSON.parse(events).changes.length,1000)
  feed.add(events)
  feed.report('journal-1000')
  server.accounts.setSelection(['100'])
  await get('/v1/assets?limit=1')
  const route=changes(20000,i=>1+(i%6666)*3)
  const times=[]
  let bytes
  for(let run=0;run<3;run++){
    const start=performance.now()
    bytes=await get(route)
    times.push(performance.now()-start)
    assert.deepEqual(JSON.parse(bytes),{changes:[],libraryRevision:journal.currentRevision(),fullResyncRequired:false})
  }
  console.log(JSON.stringify({name:'hidden-20000',bytes:bytes.length,roundTripMs:+times.sort((a,b)=>a-b)[1].toFixed(2)}))
})
