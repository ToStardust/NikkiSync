// npm run build, then run from the repo root. No player data or external network.
import assert from 'node:assert/strict'
import {createHash,generateKeyPairSync,randomUUID,sign} from 'node:crypto'
import {mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,statSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseManager} from '@nikkisync/database'
import {LocalSyncServer} from '../../apps/pc-companion/dist/src/server/LocalSyncServer.js'
import {PairingService} from '../../apps/pc-companion/dist/src/server/PairingService.js'
import {runInNewContext} from 'node:vm'
const mini={exports:{}}
runInNewContext(readFileSync('apps/wechat-mini-program/miniprogram/lib/gallery-cache.js','utf8'),{module:mini})
const {createGalleryCache}=mini.exports
const hash=x=>createHash('sha256').update(x).digest('hex')
const elapsed=t=>Math.round((performance.now()-t)*10)/10
const size=Number(process.argv[2]??500)
assert([500,20000,50000].includes(size))
const temp=realpathSync(os.tmpdir())
const dir=realpathSync(mkdtempSync(path.join(temp,'nikki-audit-')))
assert.equal(path.dirname(dir),temp)
const db=new DatabaseManager(path.join(dir,'library.db'))
let server
function populate() {
  const insert=db.connection.prepare("INSERT INTO assets(asset_id,asset_type,asset_state,uid,captured_at,discovered_at,revision,created_at,updated_at) VALUES(?,'photo','ready',?,?,?,?,?,?)")
  const media=db.connection.prepare("INSERT INTO resources(resource_id,asset_id,role,file_name,source_path,path_key,mime_type,file_ext,size_bytes,sha256,width,height,created_at,updated_at) VALUES(?,?,'source_primary',?,?,?,'image/jpeg','.jpg',1048576,?,1920,1080,?,?)")
  db.transaction(()=>{
    for(let i=0;i<size;i++) {
      const id=String(i).padStart(8,'0'),time=new Date(Date.UTC(2026,9,1)-Math.floor(i/2)*1000).toISOString()
      const file=path.join(dir,id+'.jpg')
      insert.run('asset_'+id,String(100+i%3),time,time,i+1,time,time)
      media.run('resource_'+id,'asset_'+id,id+'.jpg',file,file.toLowerCase(),hash(id),time,time)
    }
    db.connection.prepare('UPDATE library_state SET library_revision=?').run(size)
  })
}
// Real mini-program cache policy with fake WeChat storage and 160 fixed 32 KiB objects.
function cacheProbe() {
  const files=new Map()
  let index
  const wx={env:{USER_DATA_PATH:'fixture'},getStorageSync:()=>index,setStorageSync:(_,v)=>{index=structuredClone(v)},
    getFileSystemManager:()=>({statSync:p=>({size:files.get(p)}),accessSync:p=>assert(files.has(p)),unlink:({filePath})=>files.delete(filePath)})}
  function visit() {
    let bytes=0
    const cache=createGalleryCache(wx)
    for(let i=0;i<160;i++) {
      const key=hash(String(i))
      if(cache.getPreview(key))continue
      const len=32768,p=cache.reservePreview(len)
      files.set(p,len)
      cache.savePreview(key,p,len)
      bytes+=len
    }
    return bytes
  }
  return {firstBytes:visit(),secondBytes:visit(),kept:files.size}
}
try {
  db.initialize(readFileSync('packages/database/migrations/0001_initial.sql','utf8'))
  const before=performance.now()
  populate()
  const seedMs=elapsed(before)
  server=new LocalSyncServer(db,{host:'127.0.0.1',port:0,mdns:false})
  const {port}=await server.start()
  const pair=new PairingService(db),keys=generateKeyPairSync('ed25519')
  const qr=pair.createQrPayload({host:'127.0.0.1',port,tlsFingerprintSha256:'00'.repeat(32)})
  pair.pair({pairingToken:qr.pairingToken,device:{deviceId:'audit',deviceName:'fixture',platform:'android',appVersion:'test',publicKey:keys.publicKey.export({type:'spki',format:'pem'}).toString()}},'fixture')
  async function read(limit,cursor) {
    const route='/v1/assets?limit='+limit+(cursor?'&cursor='+encodeURIComponent(cursor):'')
    const stamp=String(Date.now()),nonce=randomUUID()
    const sig=sign(null,Buffer.from(['GET',route,stamp,nonce,hash('')].join('\n')),keys.privateKey).toString('base64url')
    const res=await fetch('http://127.0.0.1:'+port+route,{headers:{'x-nikkisync-device-id':'audit','x-nikkisync-timestamp':stamp,'x-nikkisync-nonce':nonce,'x-nikkisync-signature':sig}})
    assert.equal(res.status,200)
    const body=Buffer.from(await res.arrayBuffer())
    return {bytes:body.length,...JSON.parse(body)}
  }
  async function listing(snapshot) {
    const start=performance.now()
    let bytes=0,pages=0,cursor
    if(snapshot){
      const head=await read(1)
      bytes+=head.bytes
      pages++
      if(head.libraryRevision===size && head.items[0].assetId==='asset_00000000')return {ms:elapsed(start),pages,bytes}
    }
    const ids=new Set()
    do {
      const page=await read(500,cursor)
      bytes+=page.bytes
      pages++
      for(const item of page.items){assert(!ids.has(item.assetId));ids.add(item.assetId)}
      cursor=page.nextCursor
    } while(cursor)
    assert.equal(ids.size,size)
    return {ms:elapsed(start),pages,bytes}
  }
  const first=await listing(false),reopen=await listing(true)
  db.connection.exec('UPDATE assets SET revision=revision+1 WHERE revision='+size+'; UPDATE library_state SET library_revision=library_revision+1;')
  const changed=await listing(true)
  const disk=readdirSync(dir).reduce((bytes,p)=>bytes+statSync(path.join(dir,p)).size,0)
  console.log(JSON.stringify({size,runtime:process.versions.bun??process.version,os:os.release(),cpu:os.cpus()[0].model,ramGiB:Math.round(os.totalmem()/2**30),seedMs,first,reopen,changed,disk,peakRSSKiB:process.resourceUsage().maxRSS,wx:cacheProbe()}))
} finally {
  if(server)await server.stop()
  db.close()
  if(path.dirname(realpathSync(dir))===temp && path.basename(dir).startsWith('nikki-audit-')) {
    if(process.versions.bun) Bun.gc(true)
    rmSync(dir,{force:true,recursive:true,maxRetries:5,retryDelay:200})
  }
}
