// After npm run build: bun tools/windows-performance/audit-sync-gzip.mjs 20000 --compare 3
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {gunzipSync} from 'node:zlib'
import {withSyncAlbum} from './sync-fixture.mjs'

const size=Number(process.argv[2]),mode=process.argv[3]
assert([500,20000,50000].includes(size))
const modes=['identity','gzip']
const round=n=>Math.round(n*100)/100

async function measure({wire}){
  const headers={'accept-encoding':mode}
  const run=async()=>{
    let pages=0,rows=0,wireBytes=0,jsonBytes=0,cursor
    const digest=createHash('sha256')
    do{
      const route='/v1/assets?limit=500'+(cursor?'&cursor='+encodeURIComponent(cursor):'')
      const response=await wire(route,headers)
      assert.equal(response.status,200)
      assert.equal(response.headers['content-encoding']??'identity',mode)
      assert.equal(Number(response.headers['content-length']),response.bytes.length)
      const json=mode==='gzip'?gunzipSync(response.bytes):response.bytes
      digest.update(json)
      wireBytes+=response.bytes.length
      jsonBytes+=json.length
      const page=JSON.parse(json)
      assert.equal(page.libraryRevision,size)
      assert.equal(page.items.length,500)
      for(const item of page.items){
        assert.equal(item.assetId,'asset_'+String(rows).padStart(8,'0'))
        assert.equal(item.revision,rows+1)
        assert.equal(item.uid,String(100+rows%3))
        rows++
      }
      cursor=page.nextCursor
      pages++
    }while(cursor)
    assert.equal(rows,size)
    return {pages,wireBytes,jsonBytes,sha256:digest.digest('hex')}
  }
  const startRSSKiB=Math.round(process.memoryUsage().rss/1024)
  const before=process.cpuUsage(),start=performance.now()
  const response=await run()
  const ms=round(performance.now()-start)
  const first=process.cpuUsage(before)
  const firstPeakKiB=process.resourceUsage().maxRSS
  // On Windows a single short request may consume less than one reported CPU tick.
  // Amortize CPU over 20 complete small transfers; keep first-open latency and peak separate.
  const passes=size===500?20:1
  for(let i=1;i<passes;i++)assert.deepEqual(await run(),response)
  const cpu=process.cpuUsage(before)
  const probe=await wire('/v1/assets?limit=1',headers)
  assert.equal(probe.headers['content-encoding'],undefined)
  assert.equal(JSON.parse(probe.bytes).libraryRevision,size)
  return {...response,probeBytes:probe.bytes.length,ms,startRSSKiB,firstPeakKiB,passes,
    firstCpuMs:round((first.user+first.system)/1000),cpuMs:round((cpu.user+cpu.system)/1000/passes)}
}

if(mode==='--compare'){
  const runs=Number(process.argv[4]??3)
  assert(Number.isInteger(runs)&&runs>=1&&runs<=10)
  const samples={identity:[],gzip:[]}
  let expected
  for(let i=0;i<runs;i++){
    for(const coding of i%2?[...modes].reverse():modes){
      const proc=spawnSync(process.execPath,[fileURLToPath(import.meta.url),String(size),coding],{
        windowsHide:true,encoding:'utf8',env:{...process.env,NIKKISYNC_SYNC_GZIP:'1',NIKKISYNC_BATCH_RESOURCES:'1'}
      })
      assert.equal(proc.status,0,proc.stderr)
      const {pages,wireBytes,jsonBytes,sha256,probeBytes,...metrics}=JSON.parse(proc.stdout)
      const decoded={pages,jsonBytes,sha256,probeBytes}
      expected??=decoded
      assert.deepEqual(decoded,expected)
      assert.ok(coding==='gzip'?wireBytes<jsonBytes:wireBytes===jsonBytes)
      samples[coding].push({wireBytes,...metrics})
    }
  }
  const recorded=JSON.parse(readFileSync('docs/review/2026-12-29/phase-4-measurements.json','utf8'))
  const baseline=recorded.results.find(row=>row.size===size).verifiedResponses.first
  assert.deepEqual({requests:expected.pages,bytes:expected.jsonBytes,sha256:expected.sha256},baseline)
  console.log(JSON.stringify({size,runtime:process.versions.bun?'Bun '+process.versions.bun:process.version,...expected,samples}))
}else{
  assert(modes.includes(mode))
  console.log(JSON.stringify(await withSyncAlbum(size,measure)))
}
