import assert from 'node:assert/strict'
import http from 'node:http'
import {createHash,generateKeyPairSync,randomUUID,sign} from 'node:crypto'
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {DatabaseManager} from '@nikkisync/database'
import {LocalSyncServer} from '../../apps/pc-companion/dist/src/server/LocalSyncServer.js'
import {PairingService} from '../../apps/pc-companion/dist/src/server/PairingService.js'

const hash=value=>createHash('sha256').update(value).digest('hex')
export function seedAlbum(db,size) {
  const asset=db.connection.prepare("INSERT INTO assets(asset_id,asset_type,asset_state,uid,captured_at,discovered_at,revision,created_at,updated_at) VALUES(?,'photo','ready',?,?,?,?,?,?)")
  const media=db.connection.prepare("INSERT INTO resources(resource_id,asset_id,role,file_name,source_path,path_key,mime_type,file_ext,size_bytes,sha256,width,height,created_at,updated_at) VALUES(?,?,'source_primary',?,?,?,'image/jpeg','.jpg',1048576,?,1920,1080,?,?)")
  db.transaction(()=>{
    for(let i=0;i<size;i++){
      const id=String(i).padStart(8,'0')
      // Triples intentionally straddle page boundaries. The virtual paths are
      // stable across processes and are never created, opened or scanned.
      const time=new Date(Date.UTC(2026,9,1)-Math.floor(i/3)*1000).toISOString()
      const file=path.win32.join('X:/NikkiSyncSyntheticOnly',id+'.jpg')
      asset.run('asset_'+id,String(100+i%3),time,time,i+1,time,time)
      media.run('resource_'+id,'asset_'+id,id+'.jpg',file,file.toLowerCase(),hash(id),time,time)
    }
    db.connection.prepare('UPDATE library_state SET library_revision=?').run(size)
  })
}

// Count executions, including repeated calls to a cached statement. Only used
// outside the timed pass. No parameter, path, query text or device key is logged.
export async function countQueries(db,work){
  const conn=db.connection,original=conn.prepare,own=Object.hasOwn(conn,'prepare')
  const counts={selects:0,resources:0,assetChecks:0,settings:0}
  conn.prepare=function(sql){
    const statement=original.call(conn,sql)
    if(!/^\s*SELECT\b/i.test(sql))return statement
    const count=()=>{
      counts.selects++
      if(/\bFROM\s+(\w+)/i.exec(sql)?.[1].toLowerCase()==='resources')counts.resources++
      if(/\bFROM\s+assets\s+WHERE\s+asset_id\s*=\s*\?/i.test(sql))counts.assetChecks++
      if(/\bFROM\s+app_settings\b/i.test(sql))counts.settings++
    }
    return {get(...args){count();return statement.get(...args)},all(...args){count();return statement.all(...args)}}
  }
  try{await work();return counts}
  finally{if(own)conn.prepare=original;else delete conn.prepare}
}

export async function withSyncAlbum(size,work,options={}){
  const temp=realpathSync(tmpdir()),dir=realpathSync(mkdtempSync(path.join(temp,'nikki-sync-compare-')))
  assert.equal(path.dirname(dir),temp)
  const db=new DatabaseManager(path.join(dir,'fixture.db'))
  // Bun can defer sqlite3_close until every compiled statement is finalized.
  // Track only this fixture's handles and release them after stopping the server.
  const statements=new Set()
  if(process.versions.bun){
    const prepare=db.connection.prepare.bind(db.connection)
    db.connection.prepare=sql=>{
      const statement=prepare(sql)
      statements.add(statement)
      return statement
    }
  }
  let server
  try{
    db.initialize(readFileSync('packages/database/migrations/0001_initial.sql','utf8'))
    seedAlbum(db,size)
    server=new LocalSyncServer(db,{...options,host:'127.0.0.1',port:0,mdns:false})
    const {port}=await server.start()
    const keys=generateKeyPairSync('ed25519'),pair=new PairingService(db)
    const qr=pair.createQrPayload({host:'127.0.0.1',port,tlsFingerprintSha256:'00'.repeat(32)})
    const device={deviceId:'fixture',deviceName:'fixture',platform:'android',appVersion:'test',
      publicKey:keys.publicKey.export({type:'spki',format:'pem'}).toString()}
    pair.pair({pairingToken:qr.pairingToken,device},'fixture')
    function auth(route){
      const stamp=String(Date.now()),nonce=randomUUID()
      const signature=sign(null,Buffer.from(['GET',route,stamp,nonce,hash('')].join('\n')),keys.privateKey).toString('base64url')
      return {
        'x-nikkisync-device-id':'fixture','x-nikkisync-timestamp':stamp,'x-nikkisync-nonce':nonce,'x-nikkisync-signature':signature
      }
    }
    async function get(route,expected=200,signed=true){
      // Keep phase 4's query-count and pre-compression baseline on the identity path.
      const res=await fetch('http://127.0.0.1:'+port+route,{redirect:'error',headers:{
        ...(signed?auth(route):{}),'accept-encoding':'identity'
      }})
      const bytes=Buffer.from(await res.arrayBuffer())
      assert.equal(res.status,expected)
      return bytes
    }
    // Unlike fetch, node:http exposes the actual response body before decoding.
    function wire(route,headers={},signed=true){
      return new Promise((resolve,reject)=>{
        const req=http.get({host:'127.0.0.1',port,path:route,headers:{...(signed?auth(route):{}),...headers}},response=>{
          const chunks=[]
          response.on('data',chunk=>chunks.push(chunk))
          response.on('error',reject)
          response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,bytes:Buffer.concat(chunks)}))
        })
        req.setTimeout(15000,()=>req.destroy(new Error('signed fixture request timed out')))
        req.on('error',reject)
      })
    }
    return await work({db,server,get,wire,dir})
  }finally{
    try{await server?.stop()}finally{
      for(const statement of statements)statement.finalize()
      db.close()
      assert.equal(realpathSync(dir),dir)
      assert.equal(path.dirname(dir),temp)
      assert(path.basename(dir).startsWith('nikki-sync-compare-'))
      rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200})
    }
  }
}
