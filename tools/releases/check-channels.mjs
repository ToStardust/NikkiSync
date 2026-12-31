import {createHash} from 'node:crypto'
import {execFile} from 'node:child_process'
import {createWriteStream, existsSync, readFileSync, readdirSync} from 'node:fs'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'
import {pipeline} from 'node:stream/promises'
import {audit, readSources, checkUrl} from './channel-audit.mjs'

async function* stream(url,limit,get,timeout){
  const signal=AbortSignal.timeout(timeout)
  for(let hop=0;hop<6;hop++){
    checkUrl(url)
    const r=await get(url,{method:'GET',redirect:'manual',signal,headers:{'User-Agent':'NikkiSync-channel-audit','Accept-Encoding':'identity'}})
    if(r.status>=300&&r.status<400&&r.headers.has('location')){
      await r.body?.cancel()
      url=new URL(r.headers.get('location'),url).href
      continue
    }
    const length=r.headers.get('content-length')
    if(r.status!==200||!r.body||Number(length)>limit){
      await r.body?.cancel()
      throw new Error('unexpected HTTP status or size')
    }
    let size=0
    for await(const part of r.body){
      size+=part.length
      if(size>limit)throw new Error('response exceeded limit')
      yield part
    }
    if(!size||(length!==null&&size!==Number(length)))throw new Error('incomplete response')
    return
  }
  throw new Error('too many redirects')
}

export async function readSmall(url,limit,get=fetch){
  const parts=[]
  for await(const chunk of stream(url,limit,get,30000))parts.push(chunk)
  return Buffer.concat(parts)
}
const run=promisify(execFile)
const options={windowsHide:true,timeout:60000,maxBuffer:4*1024*1024}
async function apk(file){
  const sdk=process.env.ANDROID_HOME||process.env.ANDROID_SDK_ROOT
  const tools=join(sdk,'build-tools')
  const dir=readdirSync(tools).filter(v=>/^\d+\.\d+\.\d+$/.test(v)).sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))
    .map(v=>join(tools,v)).find(p=>existsSync(join(p,'lib','apksigner.jar'))&&existsSync(join(p,'aapt.exe')))
  const java=join(process.env.JAVA_HOME,'bin','java.exe')
  const {stdout}=await run(java,['-jar',join(dir,'lib','apksigner.jar'),'verify','--print-certs',file],options)
  const certs=[...stdout.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-f0-9]{64})\s*$/gmi)]
  const {stdout:info}=await run(join(dir,'aapt.exe'),['dump','badging',file],options)
  const pkg=info.match(/^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m)
  if(!pkg)throw new Error('unreadable package')
  return {appId:pkg[1],version:pkg[3],build:Number(pkg[2]),signer:certs.length===1?certs[0][1].toLowerCase():null}
}
async function exe(file){
  // Read PE resources and Windows trust status. Never start a retrieved executable.
  const script=[
    "$ErrorActionPreference='Stop'",
    '$path=$env:NIKKI_AUDIT_EXE',
    '$s=Get-AuthenticodeSignature -LiteralPath $path',
    '$version=[System.Diagnostics.FileVersionInfo]::GetVersionInfo($path).ProductVersion',
    '[PSCustomObject]@{version=$version;authenticode=[string]$s.Status;signer=$s.SignerCertificate.Thumbprint;timestamped=($null -ne $s.TimeStamperCertificate)} | ConvertTo-Json -Compress'
  ].join(';')
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0')
  const {stdout}=await run(join(shell,'powershell.exe'),['-NoProfile','-NonInteractive','-Command',script],
    {...options,env:{...process.env,NIKKI_AUDIT_EXE:file,PSModulePath:join(shell,'Modules')}})
  const info=JSON.parse(stdout)
  return {...info,version:info.version?.split('+')[0]}
}

export async function inspectArtifact({kind,url},get=fetch){
  const dir=kind==='delta'?null:await mkdtemp(join(tmpdir(),'nikki-channel-'))
  try{
    const digest=createHash('sha256')
    let size=0
    async function* chunks(){
      for await(const chunk of stream(url,kind==='android'?200*1024*1024:536870912,get,300000)){
        size+=chunk.length
        digest.update(chunk)
        yield chunk
      }
    }
    if(!dir){
      for await(const _ of chunks()){ /* Hash the delta in memory, never apply it. */ }
      return {size,sha256:digest.digest('hex')}
    }
    const file=join(dir,kind==='android'?'release.apk':'release.exe')
    await pipeline(chunks(),createWriteStream(file,{flags:'wx'}))
    const result={size,sha256:digest.digest('hex')}
    try{return {...result,...await (kind==='android'?apk(file):exe(file))}}
    catch{return {...result,inspectionFailed:true}}
  }finally{
    if(dir)await rm(dir,{recursive:true,force:true,maxRetries:4})
  }
}

async function retry(operation){
  try{return await operation()}
  catch{return operation()}
}
async function main(){
  const args=process.argv.slice(2)
  if(args.some(a=>!['--deltas','--json'].includes(a)))throw new Error('usage: node tools/releases/check-channels.mjs [--deltas] [--json]')
  const publicKey=readFileSync(new URL('../../apps/windows-shell/Assets/update-public-key.pem',import.meta.url))
  const sources=readSources()
  const report=await audit({publicKey,sources,deltas:args.includes('--deltas'),
    read:(url,limit)=>retry(()=>readSmall(url,limit)),
    inspect:entry=>retry(()=>inspectArtifact(entry))})
  if(args.includes('--json'))console.log(JSON.stringify(report,null,2))
  else{
    console.log('GitHub',report.release??'unavailable',report.checksumFile?'SHA256SUMS present':'no SHA256SUMS')
    console.log('Verified release manifests',report.signedRelease??{})
    console.log('Source defaults',report.defaults)
    console.log('Desktop',report.desktop.version,report.desktop.url)
    for(const f of report.feeds)console.log('Signed',f.host,f.kind,f.version,f.build,f.sha256,'deltas',f.deltas.length)
    for(const a of report.artifacts)console.log('Read',a.url,a.size,a.sha256,a.version??'',a.build??'',a.authenticode??'',a.signer??'')
    if(!report.deltas)console.log('Delta metadata checked. Use --deltas to verify the patch bytes too.')
    for(const i of report.issues)console.log('!',i.code,i.where,i.detail??'')
    console.log(report.issues.length,'findings')
  }
  if(report.issues.length)process.exitCode=1
}
if(import.meta.main)main().catch(e=>{console.error('Audit could not start:',e.message);process.exitCode=2})
