// Run npm run build first, then bun tools/windows-performance/audit-sync-pages.mjs 20000 --compare 3
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {countQueries,withSyncAlbum} from './sync-fixture.mjs'

const size=Number(process.argv[2]??500)
assert([500,20000,50000].includes(size))

async function measure({db,get}){
  const run=async(snapshot=false)=>{
    const digest=createHash('sha256')
    let pages=0,bytes=0,rows=0,cursor
    const read=async limit=>{
      const response=await get('/v1/assets?limit='+limit+(cursor?'&cursor='+encodeURIComponent(cursor):''))
      digest.update(response)
      pages++
      bytes+=response.length
      return JSON.parse(response)
    }
    const start=performance.now()
    const head=snapshot?await read(1):null
    if(!head||head.libraryRevision!==size||head.items[0].assetId!=='asset_00000000'){
      do{
        const page=await read(500)
        for(const item of page.items){
          assert.equal(item.assetId,'asset_'+String(rows).padStart(8,'0'))
          assert.equal(item.revision,rows+1+Number(!!head&&rows===size-1))
          rows++
        }
        cursor=page.nextCursor
      }while(cursor)
      assert.equal(rows,size)
    }
    return {ms:+(performance.now()-start).toFixed(2),pages,bytes,digest:digest.digest('hex')}
  }
  const startRSSKiB=Math.round(process.memoryUsage().rss/1024)
  const first=await run()
  const firstPeakKiB=process.resourceUsage().maxRSS
  const reopen=await run(true)
  db.transaction(()=>{
    db.connection.prepare('UPDATE assets SET revision=revision+1 WHERE revision=?').run(size)
    db.connection.exec('UPDATE library_state SET library_revision=library_revision+1')
  })
  const changed=await run(true)
  const peakKiB=process.resourceUsage().maxRSS
  // Count a separate full pass after timing. Revision changes do not affect
  // the number of queries in an unfiltered full pass.
  const queries=await countQueries(db,async()=>{
    let cursor
    do{
      const response=await get('/v1/assets?limit=500'+(cursor?'&cursor='+encodeURIComponent(cursor):''))
      cursor=JSON.parse(response).nextCursor
    }while(cursor)
  })
  const headQueries=await countQueries(db,()=>get('/v1/assets?limit=1'))
  return {size,runtime:process.versions.bun??process.version,first,reopen,changed,startRSSKiB,firstPeakKiB,peakKiB,queries,headQueries}
}

if(process.argv[3]==='--compare'){
  const runs=Number(process.argv[4]??3)
  assert(Number.isInteger(runs)&&runs>=1&&runs<=10)
  const results={single:[],batch:[]}
  let reference
  for(let i=0;i<runs;i++){
    for(const mode of i%2?['batch','single']:['single','batch']){
      const proc=spawnSync(process.execPath,[fileURLToPath(import.meta.url),String(size)],{
        env:{...process.env,NIKKISYNC_BATCH_RESOURCES:mode==='batch'?'1':'0'},windowsHide:true,encoding:'utf8'
      })
      assert.equal(proc.status,0,proc.stderr)
      const sample=JSON.parse(proc.stdout)
      const responses=['first','reopen','changed'].map(key=>[sample[key].pages,sample[key].bytes,sample[key].digest])
      reference??=responses
      assert.deepEqual(responses,reference)
      results[mode].push(sample)
    }
  }
  const pages=Math.ceil(size/500)
  for(const sample of results.single)assert.equal(sample.queries.resources,size)
  for(const sample of results.batch)assert.equal(sample.queries.resources,pages)
  console.log(JSON.stringify({size,runs,results}))
}else{
  console.log(JSON.stringify(await withSyncAlbum(size,measure)))
}
