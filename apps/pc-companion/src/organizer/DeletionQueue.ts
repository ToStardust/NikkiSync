import {createHash,randomUUID} from 'node:crypto'
import {createReadStream,type Stats} from 'node:fs'
import {lstat,realpath,readdir} from 'node:fs/promises'
import path from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {SyncReadRepository,type DatabaseManager} from '@nikkisync/database'
import {jpegImageLength} from '../scanner/JpegImageBoundary.js'
import {isNativePhotoSource} from '../scanner/NativePhotoLayout.js'
import {mediaFingerprint} from '../server/MediaFingerprint.js'
import {hardLinksFor as nativeHardLinksFor,recycleMany as nativeRecycleMany} from './NativeMediaOperations.js'
import {absent,describeFiles,dispatchGroups,reconcileResults,validationFailure,type FileOutcome} from './DeletionProgress.js'

export type FilePlan={path:string;sha256:string;size:number}
type HardLinkGroup={paths:string[];inScope:string[]}
type Plan={files:FilePlan[];revision:number;mediaFingerprint?:string;batchVerification?:boolean;hardLinks?:HardLinkGroup[];outcomes?:FileOutcome[]}
export type FileResult={path:string;recycled:boolean;reason?:string}
export interface DeletionQueueOptions {
  exportsFor?:(source:string)=>FilePlan[]
  recycleMany?:(files:FilePlan[])=>Promise<FileResult[]>
  preview?:(file:FilePlan)=>Promise<Uint8Array>
  hardLinksFor?:(source:string)=>Promise<string[]>
}
type Work={kind:'prepare'|'execute';approval?:string}
type CatalogEntry={path:string;size:number;imageHash:string}
type Batch={catalog?:Promise<CatalogEntry[]>;recycled:Map<string,FilePlan>;attempted:Set<string>}
export type DeleteIntent={id:string;assetId:string;revision:number;cancel?:boolean;approval?:string;mediaFingerprint?:string;batchVerification?:boolean;resultAck?:boolean}
type Row={id:string;device:string;asset_id:string;state:string;plan:string;message:string;lease:number;approval:string;dismissed:number}
const wechatSessionEnded = '小程序连接已结束'
const damagedPlan = '上次处理记录不完整，请核对原位置和回收站，不会自动重试'
function readPlan(raw:string):Plan|undefined{
  try{
    const plan=JSON.parse(raw) as Plan
    if(!Number.isSafeInteger(plan.revision)||plan.revision<0||!Array.isArray(plan.files)||plan.files.length>100)return
    if(plan.files.some(file=>!path.isAbsolute(file.path)||!Number.isSafeInteger(file.size)||file.size<0||!/^[a-f0-9]{64}$/.test(file.sha256)))return
    if(plan.hardLinks!==undefined&&(!Array.isArray(plan.hardLinks)||plan.hardLinks.some(group=>
      ![group.paths,group.inScope].every(paths=>Array.isArray(paths)&&paths.length>0&&paths.length<=100&&paths.every(p=>path.isAbsolute(p))))))return
    if(plan.outcomes!==undefined&&(!Array.isArray(plan.outcomes)||plan.outcomes.length!==plan.files.length))return
    return plan
  }catch{return}
}
const within=(file:string,root:string)=>{const rel=path.relative(root,file);return rel!==''&&!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel)}
async function hash(file:string,end?:number):Promise<string>{const digest=createHash('sha256');for await(const bytes of createReadStream(file,end===undefined?{}:{end:end-1}))digest.update(bytes);return digest.digest('hex')}
function planFailure(error:unknown,fallback:string):string{
  const code=error instanceof Error?((error as NodeJS.ErrnoException).code??error.message):''
  switch(code){
    case 'attempted':return '本次处理已尝试回收同一关联文件，请核对原位置和回收站，未重复提交'
    case 'hard_link':return '无法核对照片的硬链接位置，原文件保留；请检查文件访问权限后重试'
    case 'hard_link_changed':return '照片的硬链接位置已变化，未执行删除；请重新选择'
    case 'link':return '照片或目录使用了路径链接，暂不支持安全回收；原文件保留，请在电脑原位置处理'
    case 'scope':return '照片已不在当前同步目录内，未执行删除；请检查同步目录后重新选择'
    case 'ENOENT':case 'ENOTDIR':return '关联文件已不存在或位置已移动，未执行删除；请重新扫描后选择'
    case 'EACCES':case 'EPERM':case 'EBUSY':return '无法读取关联文件，未执行删除；请检查是否被占用或没有访问权限'
    case 'not_regular':return '关联路径不是普通照片文件，未执行删除；请检查电脑中的原文件'
    default:return fallback
  }
}

/** Phone submits intent only. Execution is exposed exclusively by the authenticated loopback desktop API. */
export class DeletionQueue {
  private reads:SyncReadRepository
  private serial:Promise<unknown>=Promise.resolve()
  private needsRescan=false
  private jobs=new Map<string,Work>()
  private inFlight=new Set<string>()
  private worker:Promise<void>|undefined
  private closing=false
  private previews=new Map<string,{promise:Promise<Uint8Array>;bytes?:Uint8Array}>()
  private previewBytes=0
  private metrics={catalogPasses:0,catalogImages:0,prepared:0,recycled:0,failedBatches:0}
  constructor(private db:DatabaseManager,private roots:()=>string[],private rescan:()=>Promise<unknown>,
    private recycle:(file:FilePlan)=>Promise<void>=recycleFile,private clock=()=>Date.now(),private batchFiles:(work:()=>Promise<void>)=>Promise<void>=work=>work(),private options:DeletionQueueOptions={}){
    this.reads=new SyncReadRepository(db)
    db.connection.exec(`CREATE TABLE IF NOT EXISTS organizer_deletions(id TEXT PRIMARY KEY,device TEXT NOT NULL,asset_id TEXT NOT NULL,state TEXT NOT NULL,plan TEXT NOT NULL,message TEXT NOT NULL,lease INTEGER NOT NULL,approval TEXT NOT NULL DEFAULT '')`)
    if(!db.connection.prepare('PRAGMA table_info(organizer_deletions)').all().some(row=>row.name==='approval'))db.connection.exec("ALTER TABLE organizer_deletions ADD COLUMN approval TEXT NOT NULL DEFAULT ''")
    if(!db.connection.prepare('PRAGMA table_info(organizer_deletions)').all().some(row=>row.name==='dismissed'))db.connection.exec('ALTER TABLE organizer_deletions ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0')
    // A process interruption may have recycled a subset. Never replay an uncertain deletion automatically.
    this.db.transaction(()=>{
      const fail=db.connection.prepare("UPDATE organizer_deletions SET state='failed',message=?,approval='',lease=0 WHERE id=?")
      for(const row of db.connection.prepare("SELECT id,state,plan FROM organizer_deletions WHERE state IN ('preparing','pending','confirming','queued','checking','executing')").all() as Row[]){
        const plan=readPlan(row.plan)
        if(!plan||(!plan.files.length&&row.state!=='preparing')||(plan.outcomes&&row.state!=='executing')){
          fail.run(damagedPlan,row.id)
        }else if(row.state==='executing'){
          const done=plan.outcomes?.filter(value=>value==='recycled').length??0
          const count=plan.outcomes?`，已确认回收 ${done}/${plan.files.length} 个文件`:''
          fail.run('上次处理被中断'+count+'，请检查原位置和回收站，不会自动重试',row.id)
        }
      }
      db.connection.prepare("UPDATE organizer_deletions SET state='pending',approval='',message='电脑重启，请重新确认',lease=0 WHERE state IN ('confirming','queued','checking')").run()
      db.connection.prepare("UPDATE organizer_deletions SET lease=0 WHERE state IN ('preparing','pending')").run()
      db.connection.prepare("UPDATE organizer_deletions SET state='cancelled',approval='',lease=0,message=? WHERE device LIKE 'wechat:%' AND state IN ('preparing','pending','confirming','queued','checking')").run(wechatSessionEnded+'，请重新选择')
    })
  }
  private lock<T>(work:()=>Promise<T>):Promise<T>{const next=this.serial.then(work);this.serial=next.catch(()=>{});return next}
  activity(){return {...this.metrics,queued:this.jobs.size,active:this.inFlight.size}}
  async idle(){while(this.worker)await this.worker}
  async stop(){this.closing=true;this.jobs.clear();await this.serial;await this.idle();this.previews.clear();this.previewBytes=0}
  private row(id:string){return this.db.connection.prepare('SELECT * FROM organizer_deletions WHERE id=?').get(id) as Row|undefined}
  private enqueue(id:string,work:Work){
    if(this.closing||this.jobs.has(id)||(work.kind==='prepare'&&this.inFlight.has(id)))return
    this.jobs.set(id,work)
    this.wake()
  }
  private wake(){
    if(this.closing||this.worker||!this.jobs.size)return
    this.worker=new Promise<void>(resolve=>setImmediate(resolve)).then(()=>this.drain()).catch(async()=>{
      this.metrics.failedBatches++
      // The result transaction itself may have failed. Keep every dispatched
      // row in review and invalidate approval on all work not yet submitted.
      const interrupted=new Set([...this.inFlight,...this.jobs.keys()])
      this.jobs.clear()
      for(const id of interrupted)try{
        const row=this.row(id)
        if(row?.state==='executing')this.finish(id,'failed','处理被中断，请检查原位置和回收站，不会自动重试删除')
        else if(row?.state==='queued'||row?.state==='checking'){
          this.db.connection.prepare("UPDATE organizer_deletions SET state='pending',approval='',lease=0,message='处理被中断，此项未提交，请重新确认' WHERE id=?").run(id)
        }
      }catch{/* If the database is still unavailable, startup rechecks the persisted state. */}
      if(this.needsRescan){this.needsRescan=false;await this.rescan().catch(()=>{})}
    }).finally(()=>{this.inFlight.clear();this.worker=undefined;this.wake()})
  }
  private async drain(){
    await this.batchFiles(async()=>{
      while(this.jobs.size&&!this.closing){
        const work=[...this.jobs];this.jobs.clear();for(const [id] of work)this.inFlight.add(id)
        // One exact-image catalogue for the whole pass, rather than a complete album read for every photo.
        const batch:Batch={recycled:new Map(),attempted:new Set()}
        const completedGroups=new Set<string>()
        for(const [id,job] of work){
          if(this.closing)break
          const row=this.row(id);if(!row){this.inFlight.delete(id);continue}
          if(job.kind==='prepare'&&row.state==='preparing'){
            try{
              const requested=JSON.parse(row.plan) as Plan
              const plan=await this.plan(row.asset_id,requested.revision,batch,requested)
              if(!this.closing&&this.row(id)?.state==='preparing'){
                this.db.connection.prepare("UPDATE organizer_deletions SET plan=?,state='pending',message='等待电脑确认' WHERE id=?").run(JSON.stringify(plan),id);this.metrics.prepared++
              }
            }catch(error){if(!this.closing&&this.row(id)?.state==='preparing')this.finish(id,'changed',planFailure(error,'照片或扫描范围已变化，请重新同步后选择'))}
          }else if(job.kind==='execute'&&row.state==='queued'&&row.approval===job.approval){
            if(row.approval.startsWith('authorized:')){
              if(!completedGroups.has(row.approval)){
                completedGroups.add(row.approval)
                const group=work.filter(([,next])=>next.kind==='execute'&&next.approval===row.approval).map(([key])=>this.row(key)).filter((item):item is Row=>!!item&&item.state==='queued'&&item.approval===row.approval)
                await this.executeGroup(group,batch)
              }
            }else await this.execute(row,batch)
          }
          this.inFlight.delete(id)
        }
        if(this.needsRescan&&!this.jobs.size){this.needsRescan=false;await this.rescan().catch(()=>{})}
      }
    })
  }
  async preview(id:string){
    const row=this.db.connection.prepare('SELECT plan FROM organizer_deletions WHERE id=?').get(id) as {plan:string}|undefined
    if(!row)return undefined
    const plan=readPlan(row.plan)
    if(!plan)return undefined
    const file=[...plan.files].sort((a,b)=>a.size-b.size).find(item=>/\.(jpe?g|png|webp)$/i.test(item.path)&&item.size<=256*1024*1024)
    if(!file)return undefined
    if(!this.options.preview){try{await this.checkFile(file,this.isPlannedHardLink(file,plan));return file.size<=32*1024*1024?file:undefined}catch{return undefined}}
    const key=createHash('sha256').update(JSON.stringify(file)).digest('hex')
    let entry=this.previews.get(key)
    if(entry){this.previews.delete(key);this.previews.set(key,entry)}
    else{
      const pending={promise:Promise.resolve(new Uint8Array())} as {promise:Promise<Uint8Array>;bytes?:Uint8Array}
      pending.promise=(async()=>{
        await this.checkFile(file,this.isPlannedHardLink(file,plan));const bytes=await this.options.preview!(file)
        if(bytes.byteLength<4||bytes.byteLength>2*1024*1024||bytes[0]!==255||bytes[1]!==216)throw new Error('preview')
        if(this.previews.get(key)===pending){pending.bytes=bytes;this.previewBytes+=bytes.byteLength;while(this.previews.size>96||this.previewBytes>32*1024*1024){const oldest=this.previews.keys().next().value!;const previous=this.previews.get(oldest);this.previews.delete(oldest);this.previewBytes-=previous?.bytes?.byteLength??0}}
        return bytes
      })().catch(error=>{if(this.previews.get(key)===pending)this.previews.delete(key);throw error})
      entry=pending;this.previews.set(key,pending)
    }
    try{return {bytes:await entry.promise,mimeType:'image/jpeg' as const}}catch{return undefined}
  }
  // Existing non-zero dismissal values remain terminal for older clients. A phone
  // receipt (2) stops retransmission without clearing the local review (1).
  desktopList(){return this.list(undefined,undefined,true)}
  list(device?:string,requested?:Set<string>,desktop=false){
    const active="state IN ('preparing','pending','confirming','queued','checking','executing')"
    const rows=device?(requested?this.db.connection.prepare(`SELECT * FROM organizer_deletions WHERE device=? AND (${active}${requested.size?' OR id IN ('+[...requested].map(()=>'?').join(',')+')':''})`).all(device,...requested):this.db.connection.prepare('SELECT * FROM organizer_deletions WHERE device=?').all(device)):
      desktop?this.db.connection.prepare(`SELECT * FROM organizer_deletions WHERE ${active} OR id IN
        (SELECT id FROM organizer_deletions WHERE dismissed IN (0,2) AND NOT (${active}) ORDER BY rowid DESC LIMIT 500) ORDER BY rowid`).all():
      this.db.connection.prepare(`SELECT * FROM organizer_deletions WHERE dismissed=0 AND (${active} OR id IN (SELECT id FROM organizer_deletions WHERE dismissed=0 ORDER BY rowid DESC LIMIT 50))`).all()
    return rows.map(raw=>{
    const row=raw as Row;const plan:Plan=readPlan(row.plan)??{files:[],revision:0}
    const sessionCancelled=!device&&row.state==='cancelled'&&row.device.startsWith('wechat:')&&row.message.startsWith(wechatSessionEnded)
    const detail=desktop&&['failed','changed'].includes(row.state)?describeFiles(plan.files,plan.outcomes):''
    return {id:row.id,assetId:row.asset_id,state:row.state,message:row.message+detail,online:row.lease>this.clock()-45_000,resultAcknowledged:!!row.dismissed,batchVerified:row.approval.startsWith('authorized:'),batchVerification:!!plan.batchVerification,previewVersion:plan.mediaFingerprint??createHash('sha256').update(JSON.stringify(plan.files)).digest('hex'),...(device&&row.state==='confirming'?{approval:row.approval}:{}),...(sessionCancelled?{sessionCancelled:true}:{}),
      files:plan.files.map(file=>({name:path.basename(file.path),size:file.size,...(!device?{folder:path.basename(path.dirname(file.path)),...(this.isPlannedHardLink(file,plan)?{hardLink:true,location:file.path}:{})}:{})})),count:plan.files.length,
      ...(!device&&plan.hardLinks?.length?{hardLinkCount:plan.hardLinks.reduce((sum,group)=>sum+group.inScope.length,0),hardLinksOutside:plan.hardLinks.reduce((sum,group)=>sum+group.paths.length-group.inScope.length,0)}:{})}
  })}
  async sync(device:string,intents:DeleteIntent[]){return this.lock(async()=>{
    if(this.closing)throw new Error('stopping')
    if(!Array.isArray(intents)||intents.length>500)throw new Error('invalid_intents')
    const seen=new Set<string>(),received=this.clock(),existing=new Map<string,Row>()
    for(const item of intents){
      if(!item||typeof item.id!=='string'||!/^[a-zA-Z0-9-]{16,64}$/.test(item.id)||typeof item.assetId!=='string'||!/^asset_[a-zA-Z0-9_-]+$/.test(item.assetId)||!Number.isSafeInteger(item.revision)||item.revision<0||typeof(item.cancel??false)!=='boolean'||seen.has(item.id))throw new Error('invalid_intents')
      if(item.mediaFingerprint!==undefined&&!/^[a-f0-9]{64}$/.test(item.mediaFingerprint)||item.batchVerification!==undefined&&typeof item.batchVerification!=='boolean'||item.resultAck!==undefined&&typeof item.resultAck!=='boolean')throw new Error('invalid_intents')
      seen.add(item.id);const row=this.row(item.id)
      if(row){if(row.device!==device||row.asset_id!==item.assetId)throw new Error('invalid_intents');existing.set(item.id,row)}
    }
    // Apply all cancellations before scheduling any filesystem work; long hashing/native calls never hold this lock.
    for(const item of intents)if(item.cancel){const row=existing.get(item.id);if(row&&['preparing','pending','confirming','queued','checking'].includes(row.state)){this.finish(item.id,'cancelled','手机已取消');this.jobs.delete(item.id)}}
    // Reject new work as a whole before inserting any prefix of the request.
    // Explicit cancellations above remain effective even when additions do not fit.
    const activeCount=this.db.connection.prepare("SELECT count(*) AS n FROM organizer_deletions WHERE device=? AND state IN ('preparing','pending','confirming','queued','checking','executing')").get(device) as {n:number}
    const additions=intents.filter(item=>!existing.has(item.id)&&!item.cancel&&!item.resultAck).length
    if(activeCount.n+additions>500)throw new Error('queue_full')
    // Do not start the worker until all rows in this signed request commit.
    // An aborted write must never authorize a prefix of the batch.
    const execute=new Map<string,string>(),paused=new Set<string>()
    this.db.transaction(()=>{
      const approvals=new Set<string>()
      for(const item of intents){
        const row=existing.get(item.id)
        if(row){
          if(item.resultAck&&['changed','failed','recycled','cancelled','rejected'].includes(row.state))this.db.connection.prepare('UPDATE organizer_deletions SET dismissed=2 WHERE id=? AND dismissed=0').run(item.id)
          if(!item.cancel&&!row.approval.startsWith('authorized:')&&['confirming','queued','checking'].includes(row.state)&&row.lease<received-60_000){
            this.db.connection.prepare("UPDATE organizer_deletions SET state='pending',approval='',message='手机连接已中断，请重新确认' WHERE id=?").run(item.id);paused.add(item.id)
          }else if(!item.cancel&&row.state==='confirming'&&item.approval===row.approval&&row.approval){
            if(row.approval.startsWith('batch:'))approvals.add(row.approval)
            else{this.finish(item.id,'queued','手机已核对，正在排队处理');execute.set(item.id,row.approval)}
          }
          continue
        }
        if(item.resultAck)continue
        const files=item.cancel?[]:this.reads.listResources(item.assetId).filter(resource=>/^source_/.test(String(resource.role))&&/\.(jpe?g|png|webp|mp4)$/i.test(String(resource.source_path))).map(resource=>({path:String(resource.source_path),sha256:String(resource.sha256),size:Number(resource.size_bytes)}))
        this.db.connection.prepare('INSERT INTO organizer_deletions(id,device,asset_id,state,plan,message,lease) VALUES(?,?,?,?,?,?,?)').run(item.id,device,item.assetId,item.cancel?'cancelled':'preparing',JSON.stringify({files,revision:item.revision,...(item.mediaFingerprint?{mediaFingerprint:item.mediaFingerprint}:{}),...(item.batchVerification?{batchVerification:true}:{})}),item.cancel?'手机已取消':'正在核对关联文件',received)
      }
      const submitted=new Map(intents.map(item=>[item.id,item]))
      for(const approval of approvals){
        const group=this.db.connection.prepare("SELECT * FROM organizer_deletions WHERE device=? AND state='confirming' AND approval=?").all(device,approval) as Row[]
        if(!group.length||!group.every(row=>{const item=submitted.get(row.id);return item&&!item.cancel&&item.approval===approval&&row.lease>=received-60_000}))continue
        const authorized='authorized:'+approval.slice(6)
        for(const row of group){this.db.connection.prepare("UPDATE organizer_deletions SET state='queued',approval=?,message='整批已由手机核对，自动处理，无需逐张保持连接' WHERE id=? AND state='confirming'").run(authorized,row.id);execute.set(row.id,authorized)}
      }
      // A signed request is a heartbeat for this device's whole batch, including jobs already being checked.
      this.db.connection.prepare("UPDATE organizer_deletions SET lease=? WHERE device=? AND state IN ('preparing','pending','confirming','queued','checking','executing')").run(received,device)
    })
    for(const id of paused)this.jobs.delete(id)
    for(const [id,approval] of execute)this.enqueue(id,{kind:'execute',approval})
    // A restart clears in-memory jobs. A reconnect can be a heartbeat or a page
    // that omits an interrupted item; resume preparation, never its old approval.
    for(const row of this.db.connection.prepare("SELECT id FROM organizer_deletions WHERE device=? AND state='preparing'").all(device))this.enqueue(String(row.id),{kind:'prepare'})
    return this.list(device,seen)
  })}
  async dismiss(ids:string[],allFailures=false){return this.lock(async()=>{
    if(!Array.isArray(ids)||!ids.length||ids.length>500||ids.some(id=>typeof id!=='string'||!/^[a-zA-Z0-9-]{16,64}$/.test(id)))throw new Error('invalid_ids')
    this.db.transaction(()=>{if(allFailures)this.db.connection.prepare("UPDATE organizer_deletions SET dismissed=1 WHERE state IN ('changed','failed')").run();else for(const id of new Set(ids))this.db.connection.prepare("UPDATE organizer_deletions SET dismissed=1 WHERE id=? AND state IN ('changed','failed','recycled','cancelled','rejected')").run(id)})
    return {items:this.desktopList()}
  })}
  async cancelTransientSession(device:string){return this.lock(async()=>{
    if(!/^wechat:[a-f0-9-]{36}$/.test(device))throw new Error('invalid_session')
    for(const row of this.db.connection.prepare("SELECT id FROM organizer_deletions WHERE device=? AND state IN ('preparing','pending','confirming','queued','checking')").all(device)){
      this.finish(String(row.id),'cancelled',wechatSessionEnded+'，尚未执行的申请已取消');this.jobs.delete(String(row.id))
    }
    this.db.connection.prepare('UPDATE organizer_deletions SET lease=0 WHERE device=?').run(device)
  })}
  private pauseIfOffline(row:Row){
    const latest=this.row(row.id)
    if(!latest||latest.state!=='checking'||latest.approval!==row.approval)return true
    if(latest.lease<this.clock()-60_000){
      this.db.connection.prepare("UPDATE organizer_deletions SET state='pending',approval='',message='手机已离线，尚未执行；重连后请重新确认' WHERE id=?").run(row.id)
      return true
    }
    return false
  }
  async decide(id:string,approve:boolean){return this.lock(async()=>{
    const row=this.db.connection.prepare('SELECT * FROM organizer_deletions WHERE id=?').get(id) as Row|undefined
    if(this.closing||!row||!['preparing','pending','confirming','queued','checking'].includes(row.state))throw new Error('not_pending')
    if(!approve){this.finish(id,'rejected','电脑已取消');this.jobs.delete(id);return this.desktopList()}
    if(row.state==='confirming')return this.desktopList()
    if(row.state!=='pending')throw new Error('not_pending')
    if(row.lease<this.clock()-45_000)throw new Error('phone_offline')
    this.db.connection.prepare("UPDATE organizer_deletions SET state='confirming',approval=?,message='电脑已确认，等待手机核对取消记录',lease=? WHERE id=?").run((JSON.parse(row.plan) as Plan).batchVerification?'batch:'+randomUUID():randomUUID(),this.clock(),id)
    return this.desktopList()
  })}
  async approveMany(ids:string[]){return this.lock(async()=>{
    if(this.closing)throw new Error('stopping')
    if(!Array.isArray(ids)||ids.length<1||ids.length>500||ids.some(id=>typeof id!=='string'||!/^[a-zA-Z0-9-]{16,64}$/.test(id))||new Set(ids).size!==ids.length)throw new Error('invalid_ids')
    const now=this.clock();let approved=0;const challenges=new Map<string,string>()
    this.db.transaction(()=>{
      for(const id of ids){
        const row=this.db.connection.prepare('SELECT * FROM organizer_deletions WHERE id=?').get(id) as Row|undefined
        // Approve the explicit snapshot only. Offline, cancelled, completed and
        // already-confirming records cannot be added or have their challenge reset.
        if(!row||row.state!=='pending'||row.lease<=now-45_000)continue
        const modern=(JSON.parse(row.plan) as Plan).batchVerification
        let challenge=modern?challenges.get(row.device):undefined;if(!challenge){challenge=modern?'batch:'+randomUUID():randomUUID();if(modern)challenges.set(row.device,challenge)}
        this.db.connection.prepare("UPDATE organizer_deletions SET state='confirming',approval=?,message='电脑已确认，等待手机核对整批取消记录',lease=? WHERE id=?").run(challenge,now,id)
        approved++
      }
    })
    return {items:this.desktopList(),approved,skipped:ids.length-approved}
  })}
  private saveProgress(id:string,plan:Plan,state:string,message:string){
    this.db.connection.prepare('UPDATE organizer_deletions SET plan=?,state=?,message=? WHERE id=?')
      .run(JSON.stringify(plan),state,message,id)
  }
  private complete(row:Row,plan:Plan){
    const results=plan.outcomes!,done=results.filter(value=>value==='recycled').length
    if(done>0&&done===plan.files.length){
      this.saveProgress(row.id,plan,'recycled','已移入电脑回收站，可从回收站恢复')
      this.metrics.recycled++
    }else if(!done&&results.includes('changed')&&!results.includes('uncertain')){
      this.saveProgress(row.id,plan,'changed','文件内容已变化，未完成回收，请重新同步后选择')
    }else{
      const hint=results.includes('uncertain')?'部分结果待核对':'其余未回收'
      this.saveProgress(row.id,plan,'failed',`已回收 ${done}/${results.length} 个文件，${hint}，请检查原位置和回收站，不会自动重试`)
    }
  }
  private async execute(row:Row,batch:Batch){
    const id=row.id,plan=JSON.parse(row.plan) as Plan
    this.finish(id,'checking','正在核对关联文件')
    if(this.pauseIfOffline(row))return
    const remaining=plan.files.filter(file=>!this.credited(file,batch))
    try{
      if(remaining.some(file=>batch.attempted.has(file.path.toLowerCase())))throw Error('attempted')
      const current=remaining.length?await this.plan(row.asset_id,plan.revision,batch,plan):{...plan,files:[]}
      if(JSON.stringify(current)!==JSON.stringify({...plan,files:remaining}))throw new Error('changed')
      await this.verifyHardLinks(plan,batch)
      for(const file of remaining)await this.validate(file,this.isPlannedHardLink(file,plan))
    }catch(error){if(!this.closing&&this.row(id)?.state==='checking')this.finish(id,'changed',planFailure(error,'文件已变化，未执行删除；请重新同步后选择'));return}
    if(this.closing||this.pauseIfOffline(row))return
    // Older phones approve one intention at a time. Persist each confirmed move
    // before starting the next file, so restart never guesses from a missing path.
    plan.outcomes=plan.files.map(file=>this.credited(file,batch)?'recycled':'unsubmitted')
    for(const [index,file] of plan.files.entries()){
      if(plan.outcomes[index]==='recycled')continue
      if(this.closing)break
      try{await this.validate(file,this.isPlannedHardLink(file,plan))}
      catch(error){plan.outcomes[index]=validationFailure(error);break}
      if(this.closing)break
      if(this.row(id)?.state==='checking'&&this.pauseIfOffline(row))return
      if(!['checking','executing'].includes(this.row(id)?.state??''))return
      plan.outcomes[index]='uncertain'
      this.saveProgress(id,plan,'executing',`正在移入回收站 ${index+1}/${plan.files.length} 个文件`)
      batch.attempted.add(file.path.toLowerCase());this.needsRescan=true
      try{await this.recycle(file);if(!await absent(file))break}
      catch{break}
      plan.outcomes[index]='recycled'
      batch.recycled.set(file.path.toLowerCase(),file)
      this.saveProgress(id,plan,'executing',`已确认回收 ${index+1}/${plan.files.length} 个文件`)
    }
    if(['checking','executing'].includes(this.row(id)?.state??''))this.complete(row,plan)
  }
  private async executeGroup(rows:Row[],batch:Batch){
    for(const group of dispatchGroups(rows)){
      if(this.closing)return
      if(await this.dispatch(group,batch))continue
      // The helper failed or omitted evidence. Revoke authorization only for
      // untouched work. A former phone echo cannot authorize the next dispatch.
      this.db.connection.prepare(`UPDATE organizer_deletions SET state='pending',approval='',lease=0,
        message='前一批处理被中断，此项未提交，请重新确认' WHERE state IN ('checking','queued') AND approval=?`).run(group[0]!.approval)
      return
    }
  }
  private rejectPreflight(row:Row,plan:Plan,batch:Batch,checking:number,error:unknown){
    if(this.row(row.id)?.state!=='checking')return
    plan.outcomes=plan.files.map((file,index)=>this.credited(file,batch)?'recycled':
      checking===index?validationFailure(error):'unsubmitted')
    if(plan.outcomes.includes('recycled'))this.complete(row,plan)
    else this.saveProgress(row.id,plan,'changed',planFailure(error,'照片文件或同步范围已变化，未执行删除；请重新选择'))
  }
  private async dispatch(rows:Row[],batch:Batch):Promise<boolean>{
    const ready:Array<{row:Row;plan:Plan}>=[]
    const verified=new Map<FilePlan,Stats>()
    for(const row of rows){
      if(this.closing)return false
      const latest=this.row(row.id)
      if(latest?.state!=='queued'||latest.approval!==row.approval)continue
      this.finish(row.id,'checking','正在复核照片、关联文件和回收范围')
      const plan=JSON.parse(row.plan) as Plan
      let checking=-1
      try{
        if(!plan.files.length||plan.files.length>100)throw Error('invalid_plan')
        const asset=this.reads.getAsset(row.asset_id),resources=this.reads.listResources(row.asset_id)
        if(!asset||asset.asset_state==='deleted'||(plan.mediaFingerprint?mediaFingerprint(resources)!==plan.mediaFingerprint:Number(asset.revision)!==plan.revision))throw Error('changed')
        await this.verifyHardLinks(plan,batch)
        for(const [index,file] of plan.files.entries()){
          if(this.credited(file,batch))continue
          if(batch.attempted.has(file.path.toLowerCase()))throw Error('attempted')
          checking=index
          // Check all companions before dispatch. A same-size replacement of
          // the original must not cause its still-valid exports to move alone.
          verified.set(file,await this.validate(file,this.isPlannedHardLink(file,plan)))
          checking=-1
        }
        ready.push({row,plan})
      }catch(error){this.rejectPreflight(row,plan,batch,checking,error)}
    }
    // Later photos can take time to hash. Recheck the earlier files just before
    // the native helper takes its own leases. Never expand the approved set.
    for(const {row,plan} of ready){
      if(this.closing)return false
      for(const [index,file] of plan.files.entries()){
        const previous=verified.get(file)
        if(!previous)continue
        try{
          const current=await lstat(file.path)
          if(current.nlink!==previous.nlink)throw Error('hard_link_changed')
          if(!current.isFile()||current.dev!==previous.dev||current.ino!==previous.ino||current.size!==previous.size||
            current.ctimeMs!==previous.ctimeMs||current.mtimeMs!==previous.mtimeMs)throw Error('changed')
          if(!this.roots().some(root=>within(file.path,path.resolve(root))))throw Error('scope')
        }catch(error){this.rejectPreflight(row,plan,batch,index,error);break}
      }
    }
    if(this.closing)return false
    const selected=ready.filter(({row})=>{
      const latest=this.row(row.id)
      return latest?.state==='checking'&&latest.approval===row.approval
    })
    if(!selected.length)return true
    const files=new Map<string,FilePlan>()
    for(const {plan} of selected)for(const file of plan.files){
      if(this.credited(file,batch))continue
      const key=file.path.toLowerCase(),old=files.get(key)
      if(old&&(old.sha256!==file.sha256||old.size!==file.size)){
        for(const {row} of selected)this.finish(row.id,'changed','本批关联文件已变化，未执行删除；请重新选择')
        return true
      }
      files.set(key,file)
    }
    this.db.transaction(()=>{
      for(const {row,plan} of selected){
        plan.outcomes=plan.files.map(file=>this.credited(file,batch)?'recycled':'uncertain')
        this.saveProgress(row.id,plan,'executing','手机已核对本批，正在批量移入回收站，可关闭 App')
      }
    })
    let outcomes=new Map<string,FileOutcome>()
    if(files.size){
      this.needsRescan=true
      for(const key of files.keys())batch.attempted.add(key)
      try{
        const chunk=[...files.values()]
        if(this.options.recycleMany||this.recycle===recycleFile){
          const results=await (this.options.recycleMany??nativeRecycleMany)(chunk)
          outcomes=await reconcileResults(chunk,results)
        }else{
          for(const [key,file] of files){
            if(this.closing)break
            await this.validate(file,selected.some(item=>this.isPlannedHardLink(file,item.plan)))
            await this.recycle(file)
            if(!await absent(file))break
            outcomes.set(key,'recycled')
          }
        }
      }catch{this.metrics.failedBatches++}
    }
    for(const [key,file] of files)if(outcomes.get(key)==='recycled')batch.recycled.set(key,file)
    this.db.transaction(()=>{
      for(const {row,plan} of selected){
        plan.outcomes=plan.files.map(file=>this.credited(file,batch)?'recycled':outcomes.get(file.path.toLowerCase())??'uncertain')
        this.complete(row,plan)
      }
    })
    return outcomes.size===files.size&&![...outcomes.values()].includes('uncertain')
  }
  private finish(id:string,state:string,message:string){this.db.connection.prepare('UPDATE organizer_deletions SET state=?,message=? WHERE id=?').run(state,message,id)}
  private credited(file:FilePlan,batch:Batch){const done=batch.recycled.get(file.path.toLowerCase());return done?.sha256===file.sha256&&done.size===file.size}
  private async safe(file:string,allowHardLink=false){
    if(!path.isAbsolute(file))throw new Error('scope')
    const full=path.resolve(file),physical=await realpath(full)
    if(physical.toLowerCase()!==full.toLowerCase()||(await lstat(full)).isSymbolicLink())throw new Error('link')
    let allowed=false
    for(const root of this.roots())if(within(full,path.resolve(root))&&within(physical,await realpath(root)))allowed=true
    if(!allowed)throw new Error('scope')
    const info=await lstat(full);if(!info.isFile())throw new Error('not_regular');if(info.nlink>1&&!allowHardLink)throw new Error('hard_link')
    return info
  }
  private async validate(file:FilePlan,allowHardLink=false){
    const info=await this.safe(file.path,allowHardLink)
    if(info.size!==file.size||await hash(file.path)!==file.sha256)throw new Error('changed')
    return info
  }
  private async checkFile(file:FilePlan,allowHardLink=false){const info=await this.safe(file.path,allowHardLink);if(info.size!==file.size)throw new Error('changed')}
  private isPlannedHardLink(file:FilePlan,plan:Plan){return !!plan.hardLinks?.some(group=>group.inScope.some(item=>item.toLowerCase()===file.path.toLowerCase()))}
  private async enumerateHardLinks(file:string,count?:number){
    let paths:string[]
    try{paths=await (this.options.hardLinksFor??nativeHardLinksFor)(file)}catch{throw new Error('hard_link')}
    if(!Array.isArray(paths)||paths.length<2||paths.length>100||paths.some(item=>typeof item!=='string'||!path.isAbsolute(item)))throw new Error('hard_link')
    paths=paths.map(item=>path.resolve(item)).sort((a,b)=>a.toLowerCase().localeCompare(b.toLowerCase()))
    if(new Set(paths.map(item=>item.toLowerCase())).size!==paths.length||!paths.some(item=>item.toLowerCase()===path.resolve(file).toLowerCase())||(count!==undefined&&paths.length!==count))throw new Error('hard_link_changed')
    return paths
  }
  private async verifyHardLinks(plan:Plan,batch:Batch){
    for(const group of plan.hardLinks??[]){
      const remaining=group.inScope.filter(item=>!batch.recycled.has(item.toLowerCase()))
      if(!remaining.length)continue
      if(remaining.length!==group.inScope.length)throw new Error('hard_link_changed')
      const current=await this.enumerateHardLinks(remaining[0]!)
      if(JSON.stringify(current.map(item=>item.toLowerCase()))!==JSON.stringify(group.paths.map(item=>item.toLowerCase())))throw new Error('hard_link_changed')
    }
  }
  private async plan(assetId:string,revision:number,batch:Batch,requested?:Plan):Promise<Plan>{
    const asset=this.reads.getAsset(assetId)
    const all=this.reads.listResources(assetId)
    if(!asset||asset.asset_state==='deleted'||(requested?.mediaFingerprint?mediaFingerprint(all)!==requested.mediaFingerprint:Number(asset.revision)!==revision))throw new Error('changed')
    const resources=all.filter(resource=>/^source_/.test(String(resource.role))&&resource.stable_state==='stable')
    if(!resources.length||resources.length>24)throw new Error('resources')
    const files:FilePlan[]=[];const imageHashes=new Set<string>()
    for(const resource of resources){
      const file={path:String(resource.source_path),sha256:String(resource.sha256),size:Number(resource.size_bytes)}
      if(!/\.(jpe?g|png|webp|mp4)$/i.test(file.path)||!/^source_/.test(String(resource.role))||!/^[a-f0-9]{64}$/.test(file.sha256))throw new Error('resource')
      if(this.credited(file,batch))continue
      if(requested?.batchVerification)await this.checkFile(file,true);else await this.validate(file,true);files.push(file)
      if(String(resource.role)==='source_high_quality'&&isNativePhotoSource(file.path)&&/\.jpe?g$/i.test(file.path)){
        if(this.options.exportsFor){for(const copy of this.options.exportsFor(file.path)){if(this.credited(copy,batch))continue;await this.checkFile(copy,true);files.push(copy)}}
        else{const end=await jpegImageLength(file.path,file.size);if(end)imageHashes.add(await hash(file.path,end))}
      }
    }
    // Export duplicates were suppressed by the scanner; include only exact image-byte matches, never filename guesses.
    if(imageHashes.size){
      const catalog=await(batch.catalog??=this.catalog())
      for(const entry of catalog)if(imageHashes.has(entry.imageHash)&&!batch.recycled.has(entry.path.toLowerCase())){
        // Catalogue matches are hints only. Recheck selected image bytes and full fingerprint before adding them.
        const info=await this.safe(entry.path,true),end=await jpegImageLength(entry.path,info.size)
        if(info.size!==entry.size||!end||!imageHashes.has(await hash(entry.path,end)))throw new Error('changed')
        files.push({path:entry.path,size:info.size,sha256:await hash(entry.path)})
      }
    }
    const groups:HardLinkGroup[]=[],grouped=new Set<string>()
    for(const file of [...files]){
      const info=await this.safe(file.path,true),key=path.resolve(file.path).toLowerCase()
      if(info.nlink<=1||grouped.has(key))continue
      const paths=await this.enumerateHardLinks(file.path,info.nlink),inScope:string[]=[]
      for(const linked of paths){
        let linkedInfo
        try{linkedInfo=await this.safe(linked,true)}catch(error){if(error instanceof Error&&error.message==='scope')continue;throw error}
        if(!/\.(jpe?g|png|webp|mp4)$/i.test(linked)||linkedInfo.size!==file.size)throw new Error('hard_link')
        inScope.push(linked);files.push({path:linked,size:file.size,sha256:file.sha256});grouped.add(linked.toLowerCase())
      }
      if(!inScope.some(item=>item.toLowerCase()===key))throw new Error('hard_link_changed')
      groups.push({paths,inScope})
    }
    const unique=[...new Map(files.map(file=>[file.path.toLowerCase(),file])).values()].sort((a,b)=>a.path.localeCompare(b.path))
    if(unique.length>100)throw new Error('too_many_files')
    return {files:unique,revision,...(requested?.mediaFingerprint?{mediaFingerprint:requested.mediaFingerprint}:{}),...(requested?.batchVerification?{batchVerification:true}:{}),...(groups.length?{hardLinks:groups}:{})}
  }
  private async catalog():Promise<CatalogEntry[]>{
    this.metrics.catalogPasses++;let visited=0;const result:CatalogEntry[]=[]
    const walk=async(dir:string):Promise<void>=>{for(const entry of await readdir(dir,{withFileTypes:true})){
      if(++visited>100000)throw new Error('too_many_files')
      if(this.closing)throw new Error('stopping')
      const file=path.join(dir,entry.name);if(entry.isSymbolicLink())continue
      if(entry.isDirectory()){await walk(file);continue}
      if(!entry.isFile()||!/\.jpe?g$/i.test(file))continue
      const info=await this.safe(file,true),end=await jpegImageLength(file,info.size)
      if(end){this.metrics.catalogImages++;result.push({path:file,size:info.size,imageHash:await hash(file,end)})}
    }}
    for(const root of this.roots())if(/^ScreenShot$/i.test(path.basename(root)))await walk(root)
    return result
  }
}
async function recycleFile(file:FilePlan):Promise<void>{
  const helper=process.env.NIKKISYNC_RECYCLE_HELPER
  if(process.platform!=='win32'||!helper||!path.isAbsolute(helper))throw new Error('recycle_unavailable')
  await promisify(execFile)(helper,['--recycle-file',file.path,file.sha256,String(file.size)],{windowsHide:true,timeout:120000})
}
