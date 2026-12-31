import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash, generateKeyPairSync, sign} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {readSmall, inspectArtifact} from './check-channels.mjs'
import {audit, readSources, releaseApi, github, cnb, signer, checkUrl} from './channel-audit.mjs'

const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048})
const bytes=value=>Buffer.from(JSON.stringify(value))
const tag='v1.0.50-public-beta.1'
const date='windows-update-20261229'
const desktop='MomoCamera-Android-1.0.50.apk'
const windows='MomoCamera-PC-1.0.50.exe'
const hash='ab'.repeat(32), other='cd'.repeat(32)
function fixture() {
  const sources=readSources()
  Object.assign(sources,{direct:cnb+date+'/'+desktop,android:{version:'1.0.50',build:80},windows:{version:'1.0.50',build:500}})
  const feeds={},downloaded=[],missing=new Set()
  const assets=[desktop,windows].map(name=>({name,size:800,digest:'sha256:'+hash,browser_download_url:github+tag+'/'+name}))
  const releases=[{tag_name:'icons-123',assets:[]},{tag_name:tag,draft:false,prerelease:true,assets}]
  for(const [host,root] of [['github',github],['cnb',cnb]]){
    const base=root+date+'/'
    const common={Version:'1.0.50',Size:800,Sha256:hash,Notes:'test'}
    feeds[sources.feeds.android[host]]={...common,Schema:1,AppId:'app.nikkisync.mobile',VersionCode:80,DownloadUrl:base+desktop}
    feeds[sources.feeds.windows[host]]={...common,Schema:2,AppId:'MomoCamera.Windows',Channel:'public-beta',
      Build:500,DownloadUrl:base+'MomoCamera-PC-1.0.50-build500.exe',Sha256:hash.toUpperCase(),
      Deltas:[{BaseBuild:450,BaseSha256:other,DownloadUrl:base+'MomoCamera-Windows-from-450-to-500.xdelta3',Size:80,Sha256:other,Algorithm:'xdelta3-vcdiff'}]}
  }
  const read=async url=>{
    if(missing.has(url))throw Error('test unavailable')
    if(url===releaseApi)return bytes(releases)
    if(url.endsWith('/SHA256SUMS'))return Buffer.from(hash+'  '+desktop+'\n'+hash+' *'+windows+'\n')
    if(url.endsWith('.sig'))return sign('RSA-SHA256',bytes(feeds[url.slice(0,-4)]),privateKey)
    return bytes(feeds[url])
  }
  const inspect=async ({url,kind})=>{
    downloaded.push(url)
    const base={size:800,sha256:hash,version:'1.0.50'}
    if(kind==='delta')return {size:80,sha256:other}
    if(kind==='android')return {...base,appId:'app.nikkisync.mobile',build:80,signer}
    return {...base,authenticode:'Valid',signer:hash}
  }
  const run=async (overrides={})=>audit({publicKey,sources,read,inspect,deltas:true,...overrides})
  return {sources,assets,feeds,missing,read,inspect,downloaded,run}
}
const has=(report,code)=>assert.ok(report.issues.some(i=>i.code===code),JSON.stringify(report.issues))
test('the checked-out Android and Windows clients, both desktop views and native handlers agree on their own endpoints',()=>{
  const sources=readSources()
  assert.equal(sources.direct,'https://github.com/ToStardust/NikkiSync/releases/download/v1.0.48-public-beta.1/MomoCamera-Android-1.0.48.apk')
  assert.ok(sources.feeds.android.github.endsWith('/android/MomoCamera-Android-update.json'))
  assert.ok(sources.feeds.windows.cnb.endsWith('/windows-update/MomoCamera-Windows-update.json'))
  const read=file=>readFileSync(new URL('../../'+file,import.meta.url),'utf8')
  assert.throws(()=>readSources(file=>file.endsWith('DesktopPage.ts')?read(file).replace(sources.direct,'https://example.invalid/bad.apk'):read(file)))
  assert.throws(()=>readSources(file=>file.endsWith('AndroidUpdateClient.java')?read(file).replace('raw.githubusercontent.com','untrusted.invalid'):read(file)))
})
test('a prerelease, two independent signed mirrors, installers, checksums and two delta copies agree',async()=>{
  const f=fixture()
  f.assets.push({name:'SHA256SUMS',browser_download_url:github+tag+'/SHA256SUMS'})
  const r=await f.run()
  assert.deepEqual(r.issues,[])
  assert.equal(r.feeds.length,4)
  assert.equal(r.release,tag)
  assert.equal(f.downloaded.length,8)
  assert.equal(new Set(f.downloaded).size,8,'shared desktop URL is downloaded once')
})
test('missing or altered signatures block those feed URLs while the other sources are still checked',async()=>{
  const f=fixture()
  const a=f.sources.feeds.android.github, b=f.sources.feeds.windows.cnb
  f.missing.add(a+'.sig')
  const r=await f.run({read:async url=>url===b?Buffer.concat([await f.read(url),Buffer.from('\n')]):f.read(url)})
  has(r,'UNAVAILABLE')
  has(r,'SIGNATURE')
  assert.equal(r.feeds.length,2)
  assert.ok(!f.downloaded.includes(f.feeds[b].DownloadUrl))
  assert.ok(!f.downloaded.includes(f.feeds[a].DownloadUrl))
})
test('valid signatures cannot authorize a foreign host, malformed hash, invalid package or untrusted delta metadata',async()=>{
  const f=fixture()
  const {windows:w,android:a}=f.sources.feeds
  f.feeds[w.github].Deltas[0].BaseBuild=500
  f.feeds[w.cnb].DownloadUrl='https://example.invalid/f.exe'
  f.feeds[a.github].Sha256=hash.toUpperCase()
  f.feeds[a.cnb].AppId='other'
  const r=await f.run()
  assert.equal(r.feeds.length,0)
  assert.equal(r.issues.filter(i=>i.code==='MANIFEST').length,4)
  assert.ok(!f.downloaded.some(url=>url.includes('invalid')))
})
test('detects divergent feed fields and same-version replacements, including the delta base',async()=>{
  const f=fixture()
  f.feeds[f.sources.feeds.windows.cnb].Deltas[0].BaseSha256=hash
  f.feeds[f.sources.feeds.android.github].Sha256=other
  const r=await f.run()
  assert.equal(r.issues.filter(i=>i.code==='MIRROR').length,2)
  has(r,'CHECKSUM')
  has(r,'REPACK')
})
test('release metadata, archive identity, signer, Authenticode and byte count are independent checks',async()=>{
  const f=fixture()
  f.assets[0].digest='sha256:'+other
  const r=await f.run({inspect:async entry=>({...await f.inspect(entry),size:790,version:'1.0.51',build:81,signer:other,appId:'other',authenticode:'NotSigned'})})
  for(const code of ['SIZE','CHECKSUM','VERSION','BUILD','APP_ID','APK_SIGNER','AUTHENTICODE'])has(r,code)
})
test('detects stale desktop links and source defaults independently of correctly signed feeds',async()=>{
  const f=fixture()
  f.sources.direct=cnb+'android-update-test/MomoCamera-Android-1.0.39.apk'
  f.sources.windows.version='1.0.39'
  const r=await f.run()
  has(r,'DESKTOP_DRIFT')
  has(r,'SOURCE_DRIFT')
})
test('missing release files or disagreeing checksum files never silently pass',async()=>{
  const f=fixture()
  f.assets.pop()
  f.assets[0].digest='sha256:'+other
  f.assets.push({name:'SHA256SUMS',browser_download_url:github+tag+'/SHA256SUMS'})
  const r=await f.run()
  has(r,'RELEASE_ASSET')
  has(r,'CHECKSUM_FILE')
})
test('a signed JSON attachment on a public release must bind the exact installer and cannot lose its signature',async()=>{
  const f=fixture()
  const url=github+tag+'/MomoCamera-Windows-update.json'
  const feed=f.feeds[url]={...f.feeds[f.sources.feeds.windows.github],Schema:1,Deltas:[],DownloadUrl:github+tag+'/'+windows}
  f.assets.push({name:'MomoCamera-Windows-update.json',browser_download_url:url})
  has(await f.run(),'SIGNATURE')
  f.assets.push({name:'MomoCamera-Windows-update.json.sig',browser_download_url:url+'.sig'})
  const r=await f.run()
  assert.deepEqual(r.issues,[])
  assert.equal(r.signedRelease.windows,500)
  feed.Sha256=other
  has(await f.run(),'RELEASE_BINDING')
  feed.Sha256=hash
  has(await f.run({read:async key=>key===url+'.sig'?Buffer.alloc(256):f.read(key)}),'SIGNATURE')
})
test('a failed local verifier and a missing digest cannot be reported as a network outage or as verified',async()=>{
  const f=fixture()
  f.sources.direct=cnb+'android-update-test/MomoCamera-Android-1.0.39.apk'
  const r=await f.run({inspect:async e=>({...await f.inspect(e),inspectionFailed:e.source==='desktop'})})
  has(r,'NO_REFERENCE_DIGEST')
  has(r,'INSPECT')
  assert.ok(!r.issues.some(i=>i.code==='UNAVAILABLE'))
})
test('two matching, valid older update feeds are reported as drift even without a mirror mismatch',async()=>{
  const f=fixture()
  for(const url of Object.values(f.sources.feeds.android)){
    const m=f.feeds[url]
    m.Version='1.0.49'
    m.VersionCode=79
    m.DownloadUrl=m.DownloadUrl.replace('1.0.50','1.0.49')
  }
  const r=await f.run({deltas:false})
  assert.equal(r.issues.filter(i=>i.code==='FEED_DRIFT').length,2)
  assert.ok(!r.issues.some(i=>i.code==='MIRROR'))
  assert.ok(!f.downloaded.some(url=>url.endsWith('.xdelta3')))
})
test('unsafe requests and redirect hosts are rejected before network access',()=>{
  for (const u of ['http://github.com/ToStardust/NikkiSync','https://github.com:9999/','https://user@github.com/',
      'https://cnb.cool.bad.test/','https://127.0.0.1/','https://github.com/other/repo/releases/download/v1/a.apk']){
    assert.throws(()=>checkUrl(u))
  }
})
test('HTTP reading rejects insecure redirects and truncated or oversized bodies, even without Content-Length',async()=>{
  const url=cnb+'tag/manifest.json'
  const read=async response=>readSmall(url,4,async()=>response)
  await assert.rejects(read(Response.redirect('http://github.com/x')))
  await assert.rejects(read(new Response('12345')))
  await assert.rejects(read(new Response('1',{headers:{'Content-Length':'4'}})))
  await assert.rejects(read(new Response('123',{status:404})))
  assert.equal(String(await read(new Response('1234'))),'1234')
})
test('the full downloader follows only trusted redirects and hashes the entire patch stream',async()=>{
  const url=github+'files/test.xdelta3'
  const get=async target=>target===url?Response.redirect('https://release-assets.githubusercontent.com/synthetic'):new Response('data')
  const info=await inspectArtifact({kind:'delta',url,size:4},get)
  assert.deepEqual(info,{size:4,sha256:createHash('sha256').update('data').digest('hex')})
})
test('CNB GET may redirect to its asset host but cannot switch to an untrusted CDN',async()=>{
  const url=cnb+'files/update.json'
  const via=host=>readSmall(url,8,async u=>u===url?Response.redirect('https://'+host+'/file'):new Response('data'))
  assert.equal(String(await via('asset.cnb.cool')),'data')
  await assert.rejects(via('asset.cnb.cool.invalid'))
})
test('Windows trust and version inspection works from a PowerShell 7 parent without executing an installer',
  {skip:process.platform!=='win32'},async()=>{
  const bytes=readFileSync(join(process.env.SystemRoot,'System32','where.exe'))
  const info=await inspectArtifact({kind:'windows',url:github+'files/test.exe'},async()=>new Response(bytes))
  assert.match(info.version,/^\d+\./)
  assert.ok(info.authenticode)
})
