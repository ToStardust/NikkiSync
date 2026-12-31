// Public release inventory. No credentials or publishing clients are needed.
import {verify} from 'node:crypto'
import {readFileSync} from 'node:fs'

const repo='ToStardust/NikkiSync'
const raw='https://raw.githubusercontent.com/'+repo+'/update-channel/'
export const releaseApi='https://api.github.com/repos/'+repo+'/releases?per_page=50'
export const github='https://github.com/'+repo+'/releases/download/'
export const cnb='https://cnb.cool/nikkisync/icon-packs/-/releases/download/'
// Public signer observed on the 1.0.39, 1.0.44 and 1.0.47 APKs. Review any rotation explicitly.
export const signer='acaebeb600159243dd0df7cb70275848a71a21c2f1051e3a16086ec8adbfe5fb'
const hash=/^[a-f0-9]{64}$/i
const version=/^\d{1,4}\.\d{1,4}\.\d{1,4}$/
const positive=n=>Number.isSafeInteger(n)&&n>0
const platforms=['windows','android']
const mirrors={github,cnb}
const feeds={
  windows:{github:raw+'windows/MomoCamera-Windows-update.json',cnb:cnb+'windows-update/MomoCamera-Windows-update.json'},
  android:{github:raw+'android/MomoCamera-Android-update.json',cnb:cnb+'android-update-test/MomoCamera-Android-update.json'}
}
function requireValue(ok,field){
  if(!ok)throw new Error(field)
}
export function checkUrl(value){
  const url=new URL(value)
  requireValue(url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&!url.hash,'unsafe URL')
  requireValue(url.href===releaseApi||url.href.startsWith(raw)||url.href.startsWith(github)||
    url.href.startsWith(cnb)||url.hostname==='release-assets.githubusercontent.com'||url.hostname==='asset.cnb.cool','unexpected host/path')
  return url
}

export function readSources(read=file=>readFileSync(new URL('../../'+file,import.meta.url),'utf8')){
  const desktop=read('apps/windows-shell/Services/DesktopUpdates.cs')
  const mirror=read('apps/windows-shell/Services/UpdateMirrors.cs')
  const native=read('apps/windows-shell/Services/DesktopProjectLinks.cs')
  const page=read('apps/pc-companion/src/desktop/DesktopPage.ts')
  const project=read('apps/windows-shell/NikkiSync.WindowsShell.csproj')
  const portable=read('apps/windows-shell/package-portable.ps1')
  const gradle=read('apps/mobile/app/build.gradle.kts')
  const mobile='apps/mobile/app/src/main/java/app/nikkisync/mobile/update/'
  const java=read(mobile+'AndroidUpdateClient.java')
  const match=(source,pattern)=>{
    const m=source.match(pattern)
    requireValue(m,'missing source declaration '+pattern)
    return m[1]
  }
  const value=(source,key)=>match(source,new RegExp('\\b'+key+'\\s*=\\s*"([^"]+)"'))
  const manifest=value(desktop,'ManifestName')
  const winFeed=value(desktop,'UpdateChannelRoot')+match(desktop,/DefaultManifestUrl\s*=\s*UpdateChannelRoot\s*\+\s*"([^"]+)"\s*\+\s*ManifestName/)+manifest
  const winMirror=value(mirror,'CnbReleases')+match(mirror,/CnbWindowsManifest\s*=\s*CnbReleases\s*\+\s*"([^"]+)"\s*\+\s*DesktopRelease\.ManifestName/)+manifest
  requireValue(winFeed===feeds.windows.github&&winMirror===feeds.windows.cnb&&value(mirror,'GitHubReleases')===github,'Windows feeds')
  requireValue(match(java,/PRIMARY_FEED\s*=\s*URI\.create\(\s*"([^"]+)"/)===feeds.android.github&&
    value(java,'CNB_RELEASES')+match(java,/CNB_FEED\s*=\s*URI\.create\(CNB_RELEASES\s*\+\s*"([^"]+)"/)===feeds.android.cnb&&
    value(java,'GITHUB_RELEASES')===github,'Android feeds')
  requireValue(project.includes('Assets\\update-public-key.pem" LogicalName="MomoCamera.UpdatePublicKey"')&&
    gradle.includes('../windows-shell/Assets/update-public-key.pem')&&read(mobile+'AndroidAppUpdate.java').includes('updates/update-public-key.pem'),'embedded public keys')
  for(const [name,field,count] of [['androidDirect','AndroidDirectUrl',2],['releases','ReleasesUrl',1],['downloads','DownloadsUrl',2],['quark','QuarkDownloadsUrl',2]]){
    const links=[...page.matchAll(new RegExp('<a\\b[^>]*data-project="'+name+'"[^>]*href="([^"]+)"','g'))]
    requireValue(links.length>=count&&links.every(m=>m[1]===value(desktop,field))&&
      new RegExp('"'+name+'"\\s*=>\\s*DesktopRelease\\.'+field+'\\b').test(native),'desktop link '+name)
  }
  requireValue(value(desktop,'ReleasesUrl')+'/download/'===github,'release list')
  const direct=value(desktop,'AndroidDirectUrl')
  requireValue((direct.startsWith(cnb)||direct.startsWith(github))&&/\/MomoCamera-Android-\d+\.\d+\.\d+\.apk$/.test(direct),'desktop APK URL')
  const windows={version:match(project,/<Version>([^<]+)<\/Version>/),build:Number(match(project,/<DesktopBuild[^>]*>(\d+)<\/DesktopBuild>/))}
  requireValue(match(portable,/\$DesktopVersion\s*=\s*'([^']+)'/)===windows.version&&
    Number(match(portable,/\$DesktopBuild\s*=\s*(\d+)/))===windows.build,'Windows packaging defaults')
  const android={version:value(gradle,'versionName'),build:Number(match(gradle,/\bversionCode\s*=\s*(\d+)/))}
  requireValue(value(gradle,'applicationId')==='app.nikkisync.mobile','Android package')
  return {feeds,direct,windows,android}
}

function artifactPath(url,root){
  requireValue(typeof url==='string'&&url.startsWith(root)&&/^[\w][\w.-]*\/[\w][\w.-]*$/.test(url.slice(root.length)),'DownloadUrl')
  return url.slice(root.length)
}
function manifest(bytes,signature,key,kind,root,releaseTag){
  const android=kind==='android'
  requireValue(bytes.length>0&&bytes.length<=(android?32768:65536),'manifest size')
  if(signature.length<128||signature.length>1024||!verify('RSA-SHA256',bytes,key,signature))throw new Error('SIGNATURE')
  const m=JSON.parse(bytes.toString('utf8'))
  const build=android?m.VersionCode:m.Build
  requireValue(typeof m.Version==='string'&&version.test(m.Version)&&positive(build)&&positive(m.Size)&&
    typeof m.Sha256==='string'&&hash.test(m.Sha256),'version/build/size/hash')
  const path=artifactPath(m.DownloadUrl,root)
  const name=path.split('/')[1]
  if(android){
    requireValue(m.Schema===1&&m.AppId==='app.nikkisync.mobile'&&build<=2147483647&&m.Size<=200*1024*1024&&
      m.Sha256===m.Sha256.toLowerCase()&&(m.Notes??'').length<=2000&&name==='MomoCamera-Android-'+m.Version+'.apk','Android schema or filename')
  }else{
    requireValue([1,2].includes(m.Schema)&&m.AppId==='MomoCamera.Windows'&&['public-beta','stable'].includes(m.Channel)&&
      m.Size>=2&&m.Size<=536870912&&typeof m.Notes==='string'&&m.Notes.length<=12000&&
      (name==='MomoCamera-PC-'+m.Version+'-build'+build+'.exe'||
        (releaseTag&&path===releaseTag+'/MomoCamera-PC-'+m.Version+'.exe')),'Windows schema or filename')
  }
  const patches=m.Deltas??[]
  requireValue(Array.isArray(patches)&&patches.length<=(m.Schema===2?8:0),'Deltas')
  const bases=new Set()
  const deltas=patches.map(d=>{
    const path=artifactPath(d.DownloadUrl,root)
    requireValue(positive(d.BaseBuild)&&d.BaseBuild<build&&!bases.has(d.BaseBuild)&&hash.test(d.BaseSha256)&&hash.test(d.Sha256)&&
      positive(d.Size)&&d.Size<m.Size&&d.Algorithm==='xdelta3-vcdiff'&&
      path.endsWith('/MomoCamera-Windows-from-'+d.BaseBuild+'-to-'+build+'.xdelta3'),'delta identity')
    bases.add(d.BaseBuild)
    return {path,base:d.BaseBuild,baseSha256:d.BaseSha256.toLowerCase(),size:d.Size,sha256:d.Sha256.toLowerCase()}
  }).sort((a,b)=>a.base-b.base)
  return {kind,version:m.Version,build,schema:m.Schema,channel:m.Channel,path,size:m.Size,sha256:m.Sha256.toLowerCase(),deltas}
}

const tagPattern=/^v(\d+\.\d+\.\d+)(?:-public-beta(?:\.\d+)?)?$/
async function signedAttachment(assets,tag,kind,entry,read,key,issue){
  const name='MomoCamera-'+(kind==='windows'?'Windows':'Android')+'-update.json'
  const root=github+tag+'/'
  const parts=assets.filter(a=>a.name===name||a.name===name+'.sig')
  if(!parts.length)return
  const url=root+name
  if(parts.length!==2||![name,name+'.sig'].every(n=>parts.some(a=>a.name===n&&a.browser_download_url===root+n))){
    issue('SIGNATURE',url,'incomplete release manifest pair')
    return
  }
  let body,signature
  try{
    body=await read(url,65536)
    signature=await read(url+'.sig',1024)
  }catch{issue('UNAVAILABLE',url+' or .sig');return}
  let feed
  try{feed=manifest(body,signature,key,kind,github,tag)}
  catch(e){issue(e.message==='SIGNATURE'?'SIGNATURE':'MANIFEST',url);return}
  if(feed.version!==entry.version||github+feed.path!==entry.url||feed.sha256!==entry.sha256||feed.size!==entry.size){
    issue('RELEASE_BINDING',url)
    return
  }
  return feed.build
}

async function release(read,issue,add,publicKey){
  const list=JSON.parse((await read(releaseApi,4*1024*1024)).toString('utf8'))
  const latest=list.filter(r=>!r.draft&&tagPattern.test(r.tag_name)).sort((a,b)=>Date.parse(b.published_at)-Date.parse(a.published_at))[0]
  requireValue(latest,'no public product release in the latest 50 releases')
  const tag=latest.tag_name
  const v=tag.match(tagPattern)[1]
  const root=github+tag+'/'
  const signedRelease={}
  const sums=latest.assets.filter(a=>/^SHA256SUMS(?:\.txt)?$/i.test(a.name))
  let checksums
  if(sums.length){
    if(sums.length!==1||sums[0].browser_download_url!==root+sums[0].name)issue('CHECKSUM_FILE',tag)
    else {
      try{checksums=(await read(sums[0].browser_download_url,65536)).toString('utf8').split(/\r?\n/)}
      catch{issue('UNAVAILABLE',tag+'/SHA256SUMS')}
    }
  }
  for(const kind of platforms){
    const file=kind==='android'?'MomoCamera-Android-'+v+'.apk':'MomoCamera-PC-'+v+'.exe'
    const assets=latest.assets.filter(a=>a.name===file)
    const asset=assets[0]
    if(assets.length!==1||asset.browser_download_url!==root+file||!positive(asset.size)||asset.size>536870912||
      !/^sha256:[0-9a-f]{64}$/i.test(asset.digest)){
      issue('RELEASE_ASSET',tag+'/'+file)
      continue
    }
    const sha256=asset.digest.slice(7).toLowerCase()
    if(checksums){
      const matches=checksums.map(line=>line.match(/^([0-9a-f]{64})\s+\*?(.+)$/i)).filter(m=>m?.[2]===file)
      if(matches.length!==1||matches[0][1].toLowerCase()!==sha256)issue('CHECKSUM_FILE',file)
    }
    const entry={url:root+file,kind,version:v,size:asset.size,sha256,source:'release'}
    const build=await signedAttachment(latest.assets,tag,kind,entry,read,publicKey,issue)
    if(build){
      signedRelease[kind]=build
      entry.build=build
    }
    add(entry)
  }
  return {release:tag,version:v,checksumFile:Boolean(checksums),signedRelease}
}

export async function audit({publicKey,sources,read,inspect,deltas=false}){
  const report={feeds:[],artifacts:[],issues:[],defaults:{windows:sources.windows,android:sources.android},deltas}
  const issue=(code,where,detail)=>report.issues.push({code,where,detail})
  const entries=new Map(),byVersion=new Map()
  function add(entry){
    const key=entry.kind+' '+entry.version
    if(entry.kind!=='delta'&&entry.sha256){
      const prior=byVersion.get(key)
      if(prior&&(prior.sha256!==entry.sha256||prior.size!==entry.size))issue('REPACK',entry.url,key)
      byVersion.set(key,entry)
    }
    if(!entries.has(entry.url))entries.set(entry.url,entry)
  }
  try{Object.assign(report,await release(read,issue,add,publicKey))}
  catch{issue('UNAVAILABLE','GitHub product releases')}
  for(const kind of platforms){
    const pair=[]
    for(const [host,root] of Object.entries(mirrors)){
      const url=sources.feeds[kind][host]
      let body,signature
      try{
        body=await read(url,kind==='android'?32768:65536)
        signature=await read(url+'.sig',1024)
      }catch{issue('UNAVAILABLE',url+' or .sig');continue}
      let feed
      try{feed=manifest(body,signature,publicKey,kind,root)}
      catch(e){issue(e.message==='SIGNATURE'?'SIGNATURE':'MANIFEST',url);continue}
      pair.push(feed)
      report.feeds.push({host,url,...feed})
      add({...feed,url:root+feed.path,source:host})
      if(deltas)for(const delta of feed.deltas)add({...delta,url:root+delta.path,source:host,kind:'delta'})
      if(report.version&&feed.version!==report.version)issue('FEED_DRIFT',url,feed.version+' vs '+report.version)
      if(report.version===feed.version&&report.signedRelease[kind]&&report.signedRelease[kind]!==feed.build)
        issue('BUILD',url,'signed release '+report.signedRelease[kind]+' vs '+feed.build)
      if(feed.version===sources[kind].version&&feed.build!==sources[kind].build)issue('BUILD',url,'source '+sources[kind].build+' vs '+feed.build)
    }
    if(pair.length===2&&JSON.stringify(pair[0])!==JSON.stringify(pair[1]))issue('MIRROR',kind)
    if(report.version&&sources[kind].version!==report.version)issue('SOURCE_DRIFT',kind,sources[kind].version+' vs '+report.version)
  }
  const direct=sources.direct
  const v=direct.match(/MomoCamera-Android-(\d+\.\d+\.\d+)\.apk$/)[1]
  report.desktop={url:direct,version:v}
  if((report.version&&v!==report.version)||report.feeds.some(f=>f.kind==='android'&&f.version!==v))issue('DESKTOP_DRIFT',direct,v)
  const expected=byVersion.get('android '+v)
  add({kind:'android',source:'desktop',url:direct,version:v,sha256:expected?.sha256,size:expected?.size,build:expected?.build})
  const jobs=[...entries.values()]
  const signers=new Set()
  async function worker(){
    while(jobs.length){
      const e=jobs.shift()
      let actual
      try{actual=await inspect(e)}
      catch{
        issue('UNAVAILABLE',e.url,'incomplete download')
        continue
      }
      report.artifacts.push({url:e.url,kind:e.kind,source:e.source,expected:e.sha256,...actual})
      if(!positive(actual.size)||(e.size&&actual.size!==e.size))issue('SIZE',e.url)
      if(!hash.test(actual.sha256)||(e.sha256&&actual.sha256!==e.sha256))issue('CHECKSUM',e.url)
      if(!e.sha256)issue('NO_REFERENCE_DIGEST',e.url)
      if(e.kind==='delta')continue
      if(actual.inspectionFailed){
        issue('INSPECT',e.url,e.kind==='android'?'APK verification or SDK tool failure':'Windows trust or PE inspection failure')
        continue
      }
      if(actual.version!==e.version)issue('VERSION',e.url)
      if(e.kind==='android'){
        if(actual.appId!=='app.nikkisync.mobile')issue('APP_ID',e.url)
        if(!positive(actual.build)||(e.build&&actual.build!==e.build)||
          (sources.android.version===e.version&&actual.build!==sources.android.build))issue('BUILD',e.url)
        if(actual.signer!==signer)issue('APK_SIGNER',e.url)
      }else{
        if(actual.authenticode!=='Valid'||!actual.signer)issue('AUTHENTICODE',e.url,actual.authenticode)
        else signers.add(actual.signer)
      }
    }
  }
  await Promise.all([worker(),worker()])
  if(signers.size>1)issue('WINDOWS_SIGNER','Windows installers')
  report.artifacts.sort((a,b)=>a.url.localeCompare(b.url))
  report.issues.sort((a,b)=>a.code.localeCompare(b.code)||a.where.localeCompare(b.where))
  return report
}
