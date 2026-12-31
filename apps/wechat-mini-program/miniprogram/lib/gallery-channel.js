const { parseEncryptedQr, prologue, frame } = require('./encrypted-probe.js');
const { createGalleryPeer, createDownloadPeer, createLivePeer, sha256, sha256Original, sha256Live } = require('./noise-vendor.js');
const MAX_IMAGE = 524288, MAX_TOTAL = 16777216, MAX_ORIGINAL = 16777216, MAX_DOWNLOAD_TOTAL = 134217728;
const MAX_LIVE=100663296,MAX_LIVE_TOTAL=536870912;
const MAX_REQUESTS = 256;
const MAX_BROWSE_REQUESTS = 768;
const LEGACY_GALLERY_ITEMS = 500;
const MAX_GALLERY_ITEMS = 2048;
const MAX_EXTENDED_BROWSE_REQUESTS = 2432;
const CONNECTED_SESSION_MS = 60 * 60 * 1000;
const INTERRUPTED = '连接中断，传输未完成。';
const PHOTO_TRANSFER_TIMEOUT_MS = 120000;
const PHOTO_RETRY_DELAY_MS = 500;
const PHOTO_WINDOW_BYTES = 128 * 1024;
const MAX_PHOTO_RESUMES = 16;
const photoRead = kind => kind === 'original' || kind === 'export';
const SOCKET_ERROR_REASONS = [
  [/permission denied|operation not permitted|local network (?:access )?(?:denied|prohibited)|\b(?:EACCES|EPERM)\b|(?:缺少|没有|未开启)(?:本地网络|局域网)权限|(?:本地网络|局域网)权限(?:被拒绝|未开启)/i, 'permission'],
  [/no route to host|(?:network|host) (?:is )?unreachable|\b(?:ENETUNREACH|EHOSTUNREACH)\b|(?:网络|主机)不可达/i, 'unreachable'],
  [/connection refused|\bECONNREFUSED\b|拒绝连接|连接被拒绝/i, 'refused'],
  [/timed out|\b(?:timeout|ETIMEDOUT)\b|连接超时/i, 'timeout'],
];
function isBrowseRequest(kind,action) {
  return kind === 'list' || kind === 'browse' || kind === 'get' || kind === 'refresh' || kind==='inspiration'&&action==='galleryPreviewKeys';
}
const stableKey = value => typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
function validateMetadata(value,maxRows=16) {
  if (!['available','partial','unavailable'].includes(value.availability)||!Array.isArray(value.rows)||value.rows.length>maxRows)throw Error('Metadata bounds');
  value.rows.forEach(row=>{fields(row,['label','value']);if(typeof row.label!=='string'||!row.label.length||row.label.length>24
    ||typeof row.value!=='string'||row.value.length>160)throw Error('Metadata row');});
}
function parseGalleryQr(raw) {
  let v; try { if (typeof raw !== 'string' || raw.length > 2048) throw new Error(); v = JSON.parse(raw); } catch (_) { throw new Error('本机浏览码无效。'); }
  if (!v || !['NikkiSyncLocalGalleryPreview','NikkiSyncLocalGalleryDownload','NikkiSyncLocalGalleryLive'].includes(v.type)) throw new Error('请使用本机图库浏览码。');
  const resume=v.resume;if(resume!==undefined&&resume!==1)throw new Error('本机浏览码无效。');
  if(v.deletion!==undefined&&v.deletion!==1)throw new Error('删除申请能力无效。');
  const base=Object.assign({},v,{type:'NikkiSyncEncryptedTcpProbe'});delete base.resume;delete base.hosts;delete base.deletion;
  const out = parseEncryptedQr(JSON.stringify(base));
  if(v.hosts!==undefined){
    if(!Array.isArray(v.hosts)||!v.hosts.length||v.hosts.length>8||v.hosts[0]!==v.host||new Set(v.hosts).size!==v.hosts.length)throw new Error('本机浏览码地址无效。');
    v.hosts.forEach(host=>parseEncryptedQr(JSON.stringify(Object.assign({},base,{host}))));
    out.hosts=v.hosts.slice();
  }
  out.type = v.type;if(resume===1)out.resume=1;if(v.deletion===1)out.deletion=1;return out;
}
// Bind recovery capability and phase to Noise; the original QR PSK never authorizes recovery.
function galleryPrologue(value,resuming=false){return prologue(value)+(value.resume===1?'\nNikkiSyncGallerySession-v1':'')+(resuming?'\nNikkiSyncGalleryResume-v1':'')+(value.hosts?'\nNikkiSyncGalleryHosts-v1\n'+JSON.stringify(value.hosts):'')+(value.deletion===1?'\nNikkiSyncGalleryOnlineDeletion-v1':'');}
function encode(value) {
  const text = JSON.stringify(value).replace(/[^\x20-\x7e]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')); if (text.length > 4096) throw new Error('Invalid control message');
  return Uint8Array.from(text.split('').map(x => x.charCodeAt(0)));
}
function decode(bytes) {
  if (!bytes.length || bytes.length > 4096 || bytes.some(x => x < 32 || x > 126)) throw new Error('Invalid control message');
  return JSON.parse(Array.from(bytes).map(x => String.fromCharCode(x)).join(''));
}
function fields(value, names) { if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(x => names.indexOf(x) < 0)) throw new Error('Unexpected fields'); }
function validateExportOptions(value){fields(value,['exif','rotation']);if(typeof value.exif!=='boolean'||[0,90,180,270].indexOf(value.rotation)<0)throw new Error('Export options');return value;}
function validateBrowseQuery(value){
 fields(value,['text','version','from','to','offsetMinutes']);
 if(value.text!==undefined&&(typeof value.text!=='string'||value.text.length>80||/[\u0000-\u001f\u007f]/.test(value.text)))throw new Error('Search bounds');
 if(value.version!==undefined&&(typeof value.version!=='string'||value.version!==''&&value.version!=='unknown'&&!/^\d{1,3}(\.\d{1,3}){1,2}$/.test(value.version)))throw new Error('Version bounds');
 ['from','to'].forEach(key=>{const v=value[key];if(v!==undefined&&(typeof v!=='string'||v!==''&&(!/^\d{4}-\d\d-\d\d$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString().slice(0,10)!==v)))throw new Error('Date bounds');});
 if(value.from&&value.to&&value.from>value.to)throw new Error('Date order');
 if(value.offsetMinutes!==undefined&&(!Number.isInteger(value.offsetMinutes)||value.offsetMinutes< -720||value.offsetMinutes>840))throw new Error('Timezone bounds');return value;
}
function hashHex(bytes, original, live=false) { return Array.from(live?sha256Live(bytes):original ? sha256Original(bytes) : sha256(bytes)).map(x => ('0' + x.toString(16)).slice(-2)).join(''); }
function createGalleryDecoder(onFrame, totalLimit = MAX_TOTAL) {
  if (totalLimit !== MAX_TOTAL && totalLimit !== MAX_DOWNLOAD_TOTAL && totalLimit!==MAX_LIVE_TOTAL) throw new Error('Unknown profile');
  let buffer = new Uint8Array(0), dead = false, total = 0;
  const close = () => { dead = true; buffer.fill(0); buffer = new Uint8Array(0); };
  return { close, feed(bytes) {
    if (dead) throw new Error('Closed');
    try {
      if (!(bytes instanceof Uint8Array) || (total += bytes.length) > totalLimit) throw new Error('Limit');
      // TCP callbacks are not records. Bun/WeChat may coalesce many valid records into one event.
      // Only copy the incomplete header/current frame: retained memory never exceeds 4114 bytes.
      let offset=0;
      while (!dead && offset<bytes.length) {
        const target=buffer.length<2?2:2+buffer[0]*256+buffer[1];
        if(target>4114||target===2&&buffer.length===2)throw new Error('Frame limit');
        const take=Math.min(target-buffer.length,bytes.length-offset),next=new Uint8Array(buffer.length+take);
        next.set(buffer);next.set(bytes.subarray(offset,offset+take),buffer.length);buffer.fill(0);buffer=next;offset+=take;
        if(buffer.length<2)continue;
        const length=buffer[0]*256+buffer[1];if(!length||length>4112)throw new Error('Frame limit');
        if(buffer.length===length+2){
          const value=buffer.slice(2);buffer.fill(0);buffer=new Uint8Array(0);
          try{onFrame(value);}finally{value.fill(0);}
        }
      }
    } catch (_) { close(); throw new Error('Frame rejected'); }
  } };
}
function connectGallery(wxApi, config, hooks) {
  let socket, peer, decoder, checked, key, resumeKey, timer, deadline, stopped = false, stage = 0, serial = 0, request, canDownload = false,liveProfile=false,epoch=0,quota=0,received=0,suspended=false,targetIndex=0,dialResuming=false;
  let browseBudget = 0, browseQuota = 0, capabilitiesRead = false, galleryLimit = LEGACY_GALLERY_ITEMS;
  let expiresAt, extendedDeadline = false, galleryCache = false, liveArchive = false, windowedPhotos = false;
  let waiting, recoveringPhoto;
  const dialFailures = [];
  // Keep numeric codes and fixed categories only. Raw errors can contain LAN addresses.
  const recordDialFailure = (phase, event, error) => {
    const value = error?.errno ?? error?.errCode ?? error?.errNo;
    const code = typeof value === 'number' || typeof value === 'string' ? String(value) : '';
    const message = error?.errMsg ?? error?.message;
    const reason = typeof message === 'string' ? SOCKET_ERROR_REASONS.find(([pattern]) => pattern.test(message.slice(0, 512)))?.[1] : undefined;
    dialFailures.push({ phase, event, ...(/^-?\d{1,10}$/.test(code) ? { code } : {}), ...(reason ? { reason } : {}) });
  };
  const scheduleDeadline = () => {
    clearTimeout(deadline);
    deadline = setTimeout(() => fail(), Math.max(1, expiresAt - Date.now()));
  };
  const discardPartial = photo => {
    if (photo?.partial) { photo.partial.image.fill(0); photo.partial = null; }
  };
  const detach = keepPhoto => { ++epoch;clearTimeout(timer);timer=null;decoder?.close();peer?.close();decoder=null;peer=null;stage=0;serial=0;
    if (request?.photoRetry !== keepPhoto) discardPartial(request?.photoRetry);
    if (recoveringPhoto !== keepPhoto) discardPartial(recoveringPhoto);
    request?.image?.fill(0);const pending=[request,waiting,recoveringPhoto];request=null;waiting=null;recoveringPhoto=null;
    const old=socket;socket=null;try{old?.close();}catch(_){}return pending; };
  const notifyInterrupted = ([active, queued, photo], message, queuedMessage = message) => {
    active?.done({status:'failed',message});
    queued?.done({status:'failed',message:queuedMessage});
    photo?.done({status:'failed',message});
  };
  const cleanup = () => {const pending=detach();clearTimeout(deadline);key?.fill(0);resumeKey?.fill(0);resumeKey=null;key=null;checked=null;config=null;return pending;};
  const progress=message=>{try{hooks.progress?.(message);}catch(_){}};
  const fail = (code, message = INTERRUPTED) => { if (stopped) return;const phase=code||(stage===0?'C02':stage===1?'C03':request?.kind==='session'?'C04':'C05');stopped = true;const expired=checked&&Date.now()>=expiresAt,pending=cleanup();
    const reasons={C01:'安全接口未就绪',C02:'未连上电脑',C03:'密钥握手未完成',C04:'会话确认未完成',C05:'数据校验未通过',C06:'页面初始化失败',C07:'本次连接已达到请求上限'};
    if (hooks.failed) hooks.failed(expired?'连接已过期，请在电脑生成新浏览码。':'连接已关闭（'+phase+'：'+reasons[phase]+'）。请在电脑生成新连接码后重试。',
      expired ? {expired:true} : {phase, attempts:dialFailures.slice()});
    notifyInterrupted(pending,expired?'连接已过期。':message,expired?'连接已过期。':INTERRUPTED); };
  const close = () => { if (!stopped) { stopped = true; cleanup(); } };
  const recoverable=()=>!stopped&&!!resumeKey&&Date.now()<expiresAt&&quota<MAX_REQUESTS;
  const suspend=()=>{if(!recoverable()){close();return false;}suspended=true;notifyInterrupted(detach(),'传输已暂停，请回到前台后重试。');return true;};
  const retryPhoto = message => {
    // A recovery handshake and the replay must both fit in the existing session quota.
    if (recoveringPhoto || quota > MAX_REQUESTS - 2) return false;
    const active = request?.photoRetry;
    const queued = photoRead(waiting?.kind) ? waiting : null;
    if (!active && !queued) return false;
    const photo = active || {...queued,until:Date.now()+PHOTO_TRANSFER_TIMEOUT_MS,attempts:0};
    if (Date.now() + PHOTO_RETRY_DELAY_MS >= Math.min(photo.until, expiresAt)) return false;
    // After the first retry, a new connection must have contributed verified bytes.
    if (photo.attempts && (!windowedPhotos || photo.attempts >= MAX_PHOTO_RESUMES ||
        !request.image || request.received <= request.startOffset)) return false;
    if (windowedPhotos && active && request.image && request.received > 0) {
      photo.partial = {image:request.image, received:request.received, hash:request.hash, mime:request.mime};
      request.image = null;
    }
    photo.attempts++;

    const [interrupted, pending] = detach(photo);
    recoveringPhoto = photo;
    timer = setTimeout(() => dial(true), PHOTO_RETRY_DELAY_MS);
    try { hooks.retryingPhoto?.(photo.partial ? Math.floor(100*photo.partial.received/photo.partial.image.length) : undefined); } catch (_) {}
    notifyInterrupted([active ? null : interrupted, queued ? null : pending],message,INTERRUPTED);
    return true;
  };
  const transportLost=(event,error)=>{if(stopped||suspended)return;
    if (stage < 2) recordDialFailure(stage === 0 ? 'tcp' : 'handshake', event, error);
    if(stage<2&&!request&&targetIndex+1<(checked.hosts||[checked.host]).length
      &&Date.now()<Math.min(expiresAt,recoveringPhoto?.until??Infinity)){
      const next=targetIndex+1,resuming=dialResuming;
      const pending=detach(recoveringPhoto);recoveringPhoto=pending[2];dial(resuming,next);return;
    }
    let message=event==='timeout'?'接收数据超时。':INTERRUPTED;
    if (recoveringPhoto || request?.photoRetry?.attempts) message='原图重试失败。'+message;
    const partial = request?.photoRetry?.partial || recoveringPhoto?.partial;
    const transfer = photoRead(request?.kind) && request.image ? request : partial;
    if (transfer) message+=' 已接收 '+Math.floor(100*transfer.received/transfer.image.length)+'%。';
    if(!recoverable()){fail(undefined,message);return;}
    if(retryPhoto(message))return;
    const diagnostic=stage===0?{phase:'C02',attempts:dialFailures.slice()}:undefined;
    suspended=true;const pending=detach();hooks.disconnected?.(diagnostic);notifyInterrupted(pending,message,INTERRUPTED);};
  const send = value => { const packet = frame(peer.encrypt(encode(value))); socket.write(packet.buffer); };
  const complete = result => {
    const finished = request, next = waiting;
    if (result.status !== 'ok') finished.image?.fill(0);
    discardPartial(finished.photoRetry);
    request = null;
    waiting = null;
    clearTimeout(timer);
    try {
      if (next) {
        try { start(next.kind,next.data,next.done,next.progress); }
        catch (_) { next.done({status:'failed',message:'请求暂时不可用，请重试。'}); }
      }
      finished.done(result);
    } catch (_) { result.image?.fill(0); fail('C06'); }
  };
  const start = (kind, data, done, progress, priority, retry) => {
    const background = priority === 'thumbnail' || priority === 'prefetch';
    if (stopped || suspended || stage !== 2 || typeof done !== 'function') throw new Error('Gallery unavailable');
    if (request) {
      if (background) return false;
      // Only queue behind one small browse or preview request. Uploads send their body immediately.
      if (!request.background || waiting || kind==='inspirationUpload') throw new Error('Gallery unavailable');
      waiting = {kind,data,done,progress};
      return true;
    }
    if (Date.now() >= expiresAt) { fail(); throw new Error('Gallery expired'); }
    const browse = browseBudget && isBrowseRequest(kind,data.action);
    const remaining = browse ? browseBudget-browseQuota : MAX_REQUESTS-quota;
    if (background && remaining <= (priority === 'prefetch' ? 32 : 0)) {
      done({status:'failed',message:'本次连接的预览请求已达上限。'});
      return true;
    }
    if (browse) {
      if (browseQuota >= browseBudget) { fail('C07'); throw new Error('Gallery browse quota exhausted'); }
      browseQuota++;
    } else {
      if (quota >= MAX_REQUESTS) { fail('C07'); throw new Error('Gallery quota exhausted'); }
      quota++;
    }
    const photo = photoRead(kind);
    const until = retry?.until ?? (photo ? Date.now() + PHOTO_TRANSFER_TIMEOUT_MS : recoveringPhoto?.until);
    const timeout = ['motion','live'].includes(kind) ? 480000
      : photo || ['reference','inspirationUpload'].includes(kind) ? PHOTO_TRANSFER_TIMEOUT_MS : 20000;
    request = Object.assign({ kind, req: ++serial, done, progress, background }, data);
    const command = Object.assign({ kind, req: serial }, data);
    if (photo) {
      request.photoRetry = retry || {kind,data,done,progress,until,attempts:0};
      if (windowedPhotos) {
        request.startOffset = command.offset = retry?.partial?.received ?? 0;
        if (command.offset) command.sha256 = retry.partial.hash;
      }
    }
    timer = setTimeout(() => transportLost('timeout'), Math.max(1, Math.min(timeout, (until??Infinity)-Date.now())));
    try { send(command); }
    catch (error) { if(photo||recoveringPhoto)transportLost('write-error',error);else fail(); }
    return true;
  };
  const channel = { close, list(offset, done, priority) { if (!Number.isInteger(offset) || offset < 0 || offset > galleryLimit) throw new Error('Offset'); return start('list', { offset }, done, undefined, priority); },
    refresh(done) { if(!canDownload) throw new Error('Refresh unavailable'); start('refresh', {}, done); },
    preview(id, done, priority) { if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new Error('Photo id'); return start('get', { id }, done, undefined, priority); },
    original(id, done, progress) { if (!canDownload || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new Error('Original unavailable'); start('original', { id }, done, progress); },
    metadata(id, done) { if (!canDownload || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new Error('Metadata unavailable'); start('metadata', { id }, done); } };
  channel.browse=(offset,query,done,priority)=>{if(!canDownload||!Number.isInteger(offset)||offset<0||offset>galleryLimit)throw new Error('Browse unavailable');validateBrowseQuery(query);return start('browse',{offset,query},done,undefined,priority);};
  channel.previewCacheKeys=(ids,done,priority)=>{
    if(!galleryCache){done();return;}
    return start('inspiration',{action:'galleryPreviewKeys',input:{ids}},result=>{
      const keys=result.value?.keys;
      done(result.status==='ok'&&Array.isArray(keys)&&keys.length===ids.length&&keys.every(stableKey)?keys:undefined);
    },undefined,priority);
  };
  channel.cachedDetails=(id,version,done)=>{
    if(!galleryCache){channel.metadata(id,done);return;}
    start('inspiration',{action:'galleryCachedDetails',input:{id,...(stableKey(version)?{version}:{})}},result=>{
      if(result.status!=='ok'){done(result);return;}
      const value=result.value;
      if(!stableKey(value.version))throw Error('Details version');
      if(value.unchanged===true){
        fields(value,['version','unchanged']);
        if(value.version!==version)throw Error('Unexpected details version');
      }else{
        fields(value,['version','availability','rows','items']);
        validateMetadata(value);
        if(!Array.isArray(value.items)||value.items.length>100)throw Error('Outfit bounds');
        const keys=new Set();
        for(const item of value.items){
          fields(item,['key','name','hasIcon','cacheKey']);
          if(typeof item.key!=='string'||!/^[a-f0-9]{32}$/.test(item.key)||keys.has(item.key)||typeof item.name!=='string'
            ||!item.name.length||item.name.length>64||typeof item.hasIcon!=='boolean'||!stableKey(item.cacheKey))throw Error('Outfit cache item');
          keys.add(item.key);
        }
      }
      done({...value,status:'ok'});
    });
  };
  channel.export=(id,options,done,progress)=>{if(!canDownload||typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id))throw new Error('Export unavailable');validateExportOptions(options);start('export',{id,options},done,progress);};
  // The existing extension envelope returns an ordinary error on older PC builds.
  channel.motionRotationSupported = done => {
    if (!liveProfile) { done(false); return; }
    start('inspiration', { action: 'galleryCapabilities', input: {} }, result => {
      done(result.status === 'ok' && result.value.motionRotation === true);
    });
  };
  channel.motion = (id, done, progress, rotation = 0) => {
    if (!liveProfile || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || ![0, 90, 180, 270].includes(rotation)) throw new Error('Live unavailable');
    start('motion', rotation ? { id, rotation } : { id }, done, progress);
  };
  channel.live=(id,options,done,progress)=>{if(!liveProfile||typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id))throw new Error('Live unavailable');validateExportOptions(options);if(options.rotation!==0)throw new Error('Live rotation unavailable');start('live',{id,options},done,progress);};
  channel.outfit=(id,offset,done)=>{if(!canDownload||typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id)||!Number.isInteger(offset)||offset<0||offset>100)throw new Error('Outfit unavailable');start('outfit',{id,offset},done);};
  let cachedOutfitSupported=true;
  channel.cachedOutfit=(id,offset,done)=>{
    if(!cachedOutfitSupported){channel.outfit(id,offset,done);return;}
    if(!canDownload||typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id)||!Number.isInteger(offset)||offset<0||offset>100)throw Error('Outfit unavailable');
    start('inspiration',{action:'galleryOutfit',input:{id,offset}},result=>{
      if(result.status!=='ok'){cachedOutfitSupported=false;channel.outfit(id,offset,done);return;}
      const value=result.value;
      fields(value,['offset','total','items','next']);
      if(value.offset!==offset||!Number.isInteger(value.total)||value.total<0||value.total>100||!Array.isArray(value.items)||value.items.length!==Math.min(6,Math.max(0,value.total-offset))||value.next!==(offset+value.items.length<value.total?offset+value.items.length:null))throw Error('Outfit bounds');
      const keys=new Set();
      value.items.forEach(item=>{
        fields(item,['key','name','hasIcon','cacheKey']);
        if(typeof item.key!=='string'||!/^[a-f0-9]{32}$/.test(item.key)||keys.has(item.key)||typeof item.name!=='string'||!item.name.length||item.name.length>64||/[\u0000-\u001f\u007f]/.test(item.name)||typeof item.hasIcon!=='boolean'||item.cacheKey!==undefined&&(typeof item.cacheKey!=='string'||!/^[a-f0-9]{64}$/.test(item.cacheKey)))throw Error('Outfit item');
        keys.add(item.key);
      });
      done(Object.assign({status:'ok'},value));
    });
  };
  channel.icon=(id,key,done)=>{if(!canDownload||typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id)||typeof key!=='string'||!/^[a-f0-9]{32}$/.test(key))throw new Error('Icon unavailable');start('icon',{id,key},done);};
  channel.shareDetails=(id,done)=>{
    if(!canDownload||typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id))throw Error('Share details unavailable');
    const finish=result=>{
      if(result.status!=='ok'){done(result);return;}
      const value=result.value;
      try{
        fields(value,['rows','availability','effectIcons']);validateMetadata(value,24);
        fields(value.effectIcons,['pose','lighting','filter']);
        if(Object.values(value.effectIcons).some(key=>typeof key!=='string'||!/^[a-f0-9]{32}$/.test(key)))throw Error('Effect icon key');
      }catch(_){done({status:'failed'});return;}
      done({status:'ok',...value});
    };
    start('inspiration',{action:'galleryShareDetails',input:{id,filterIcons:true}},result=>{
      if(result.status==='ok'){finish(result);return;}
      // Older companions only accept the asset ID and can still provide pose and lighting.
      if(!socket){done(result);return;}
      start('inspiration',{action:'galleryShareDetails',input:{id}},finish);
    });
  };
  channel.suspend=suspend;
  channel.inspiration=(action,input,done)=>{if(!canDownload||!['list','save','delete','removeImage'].includes(action))throw Error('Inspiration unavailable');start('inspiration',{action,input},done);};
  channel.deletion=(action,input,done)=>{if(!canDownload||checked.deletion!==1||!['request','sync'].includes(action))throw Error('Deletion unavailable');start('deletion',{action,input},done);};
  channel.reference=(id,key,done,preview=false)=>{if(!canDownload||! /^[a-f0-9]{32}$/.test(id)||! /^[a-f0-9]{32}$/.test(key))throw Error('Reference unavailable');start('reference',{id,key,preview},done);};
  channel.inspirationUpload=(id,revision,mime,bytes,done)=>{
    if(!canDownload||! /^[a-f0-9]{32}$/.test(id)||!Number.isSafeInteger(revision)||revision<1||!(bytes instanceof Uint8Array)||bytes.length<4||bytes.length>15*1024*1024||!['image/jpeg','image/png','image/webp','image/heic','image/heif'].includes(mime))throw Error('Reference bounds');
    start('inspirationUpload',{id,revision,mime,size:bytes.length,sha256:hashHex(bytes,true)},done);
    try{for(let at=0;request&&at<bytes.length;at+=4096)socket.write(frame(peer.encrypt(bytes.subarray(at,at+4096))).buffer);}catch(_){fail();}
  };
  channel.interrupt=()=>{const retained=suspend();if(retained)hooks.disconnected?.();return retained;};
  channel.resume=()=>{if(!recoverable()){if(!stopped)fail();return false;}if(!suspended)return false;suspended=false;dial(true);return true;};
  const ready=()=>{
    key?.fill(0);key=null;dialFailures.length=0;
    if (recoveringPhoto) {
      const photo = recoveringPhoto;
      recoveringPhoto = null;
      if (Date.now() >= photo.until) {
        discardPartial(photo);
        photo.done({status:'failed',message:'原图重试失败。接收数据超时。'});
        return;
      }
      // Retry only the photo read. The caller writes to the album after full verification.
      try { start(photo.kind,photo.data,photo.done,photo.progress,undefined,photo); }
      catch (_) { discardPartial(photo); photo.done({status:'failed',message:'无法重试原图下载，请检查连接后重试。'}); }
      return;
    }
    try{hooks.ready?.({download:canDownload,export:canDownload,browse:canDownload,resume:!!resumeKey,deletion:canDownload&&checked.deletion===1,...(liveArchive?{liveArchive:true}:{})});}catch(_){fail('C06');}
  };
  const finishSession = () => {
    if (!liveProfile || capabilitiesRead) { ready(); return; }
    const connection = epoch;
    const current = () => !stopped && !suspended && connection === epoch;
    const finish = () => { capabilitiesRead = true; ready(); };
    const applyBrowseCapabilities = result => {
      galleryCache = result.status==='ok'&&result.value.galleryCache===true;
      windowedPhotos = !!resumeKey && result.status==='ok' && result.value.photoWindowBytes===PHOTO_WINDOW_BYTES;
      liveArchive = result.status==='ok'&&result.value.liveArchive===true;
      if (result.status === 'ok' && result.value.browseRequests === MAX_BROWSE_REQUESTS) {
        browseBudget = MAX_BROWSE_REQUESTS;
      }
      if (result.status !== 'ok' || result.value.extendedLibrary !== MAX_GALLERY_ITEMS) { finish(); return; }
      start('inspiration', {action:'galleryExtendedLibrary', input:{}}, accepted => {
        if (!current()) return;
        if (accepted.status === 'ok' && accepted.value.galleryItems === MAX_GALLERY_ITEMS
            && accepted.value.browseRequests === MAX_EXTENDED_BROWSE_REQUESTS) {
          galleryLimit = MAX_GALLERY_ITEMS;
          browseBudget = MAX_EXTENDED_BROWSE_REQUESTS;
        }
        finish();
      });
    };
    start('inspiration', {action:'galleryCapabilities', input:{}}, result => {
      if (!current()) return;
      if (extendedDeadline || result.status !== 'ok' || result.value.connectedSession !== true) {
        applyBrowseCapabilities(result);
        return;
      }
      start('inspiration', {action:'gallerySessionLifetime', input:{}}, lease => {
        if (!current()) return;
        const remaining = lease.value?.remainingMs;
        if (lease.status === 'ok' && Number.isInteger(remaining) && remaining > 0 && remaining <= CONNECTED_SESSION_MS) {
          expiresAt = Date.now() + remaining;
          extendedDeadline = true;
          scheduleDeadline();
        }
        applyBrowseCapabilities(result);
      });
    });
  };
  const dial=(resuming,index=0)=>{
    if (index === 0) dialFailures.length = 0;
    targetIndex=index;dialResuming=resuming;if(!recoveringPhoto)progress('正在连接电脑…');
    const connection=++epoch;
    timer=setTimeout(()=>{
      if (connection !== epoch) return;
      if (socket) { transportLost('timeout'); return; }
      recordDialFailure('entropy', 'timeout');
      fail('C01');
    },Math.max(1, Math.min(5000, (recoveringPhoto?.until??Infinity)-Date.now())));
    wxApi.getRandomValues({ length: 64, fail:error=>{
      if (connection !== epoch) return;
      recordDialFailure('entropy', 'api-error', error);
      fail('C01');
    }, success: value => {
      let entropy;
      try {
        if (!(value.randomValues instanceof ArrayBuffer) || value.randomValues.byteLength !== 64) throw new Error('RNG'); entropy = new Uint8Array(value.randomValues);
        if (stopped||connection!==epoch) { entropy.fill(0); return; } if (Date.now() >= expiresAt) throw new Error('Expired');
        peer = (liveProfile?createLivePeer:canDownload ? createDownloadPeer : createGalleryPeer)(true, resuming?resumeKey:key, galleryPrologue(checked,resuming), entropy); entropy.fill(0);socket = wxApi.createTCPSocket();
        decoder = createGalleryDecoder(bytes => {
          if (Date.now() >= expiresAt) throw new Error('Expired');
          if (stage === 1) { peer.receiveHandshake(bytes); stage = 2; clearTimeout(timer);
            if(checked.resume===1)start('session',{},result=>{if(result.status==='ok')finishSession();});else ready();return; }
          if (stage !== 2 || !request) throw new Error('Unexpected response');
          const plain = peer.decrypt(bytes);
          try {
            if(request.kind==='session'){
              const response=decode(plain);fields(response,['kind','req','key','expiresAt']);
              if(response.kind!=='session'||response.req!==request.req||typeof response.key!=='string'||!/^[a-f0-9]{64}$/.test(response.key)||response.expiresAt!==checked.expiresAt)throw new Error('Resume credential');
              const next=Uint8Array.from(response.key.match(/../g).map(x=>parseInt(x,16)));if(resumeKey&&next.some((x,i)=>x!==resumeKey[i])){next.fill(0);throw new Error('Resume credential changed');}
              resumeKey?.fill(0);resumeKey=next;complete({status:'ok'});return;
            }
            if (request.image && request.received < request.image.length) {
              const active = request;
              if (!plain.length || plain.length > (active.windowEnd ?? active.image.length) - active.received) throw new Error('Image chunk limit');
              active.image.set(plain, active.received); active.received += plain.length;
              active.progress?.(active.received, active.image.length);
              if (request === active && active.received === active.windowEnd) {
                active.windowEnd = Math.min(active.received + PHOTO_WINDOW_BYTES, active.image.length);
                try { send({kind:'photoAck',req:active.req,offset:active.received}); }
                catch (error) { transportLost('write-error',error); }
              }
              return;
            }
            const response = decode(plain); if (response.req !== request.req) throw new Error('Wrong request');
            if (response.kind === 'error') {
              const changed = request.startOffset > 0 && response.code === 'photo-changed';
              fields(response, changed ? ['kind','req','code'] : ['kind','req']);
              complete({status:'failed',message:changed ? '电脑上的照片已发生变化，请重新选择并保存。' : '电脑未能提供这项资料。'});
              return;
            }
            if(['inspiration','inspirationUpload','deletion'].includes(request.kind)){
              const prefix=request.kind==='deletion'?'deletion':'inspiration';
              if(response.kind===prefix+'-data'){
                fields(response,['kind','req','part','text']);if(response.part!==(request.parts||0)||typeof response.text!=='string'||response.text.length>500)throw Error('Inspiration chunk');
                request.parts=(request.parts||0)+1;request.text=(request.text||'')+response.text;if(request.text.length>131072)throw Error('Inspiration limit');
              }else{
                fields(response,['kind','req']);if(response.kind!==prefix+'-end')throw Error('Inspiration end');
                const value=JSON.parse(request.text||'null');if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Inspiration value');complete({status:'ok',value});
              }
            } else if (request.kind === 'list' || request.kind === 'refresh' || request.kind==='browse') {
              const browse=request.kind==='browse';fields(response, browse?['kind','req','offset','total','items','next','versions','libraryTotal']:['kind','req','offset','total','items','next']);
              if (response.kind !== request.kind || response.offset !== (request.kind === 'refresh' ? 0 : request.offset) || !Number.isInteger(response.total) || response.total < 0 || response.total > galleryLimit
                || !Array.isArray(response.items) || response.items.length > 12 || (response.next !== null && (!Number.isInteger(response.next) || response.next <= response.offset || response.next > response.total))) throw new Error('List limit');
              if(response.items.length!==Math.min(12,Math.max(0,response.total-response.offset)) || response.next!==(response.offset+response.items.length<response.total?response.offset+response.items.length:null)) throw new Error('List shape');
              const ids = new Set();
              response.items.forEach(x => { fields(x, browse?['id','date','version','versionSource','mime','live','video']:['id','date','live','video']); if (x.video!==undefined&&typeof x.video!=='boolean'||x.video===true&&x.live===true||x.live!==undefined&&typeof x.live!=='boolean'||!/^[a-f0-9]{32}$/.test(x.id) || ids.has(x.id) || typeof x.date !== 'string'
                || (x.date !== '' && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x.date) || !Number.isFinite(Date.parse(x.date))))) throw new Error('List item'); ids.add(x.id); });
              if(browse){
                if(!Number.isInteger(response.libraryTotal)||response.libraryTotal<response.total||response.libraryTotal>galleryLimit||!Array.isArray(response.versions)||response.versions.length>32)throw new Error('Version list');
                const versionNames=new Set();let sum=0;response.versions.forEach(x=>{fields(x,['version','count','inferred']);if(typeof x.version!=='string'||x.version!==''&&!/^\d{1,3}(\.\d{1,3}){1,2}$/.test(x.version)||versionNames.has(x.version)||!Number.isInteger(x.count)||x.count<1||x.count>galleryLimit||typeof x.inferred!=='boolean')throw new Error('Version entry');versionNames.add(x.version);sum+=x.count;});if(sum!==response.libraryTotal)throw new Error('Version total');
                response.items.forEach(x=>{if(typeof x.version!=='string'||x.version!==''&&!/^\d{1,3}(\.\d{1,3}){1,2}$/.test(x.version)||!['explicit','inferred','unknown'].includes(x.versionSource)||x.version===''&&x.versionSource!=='unknown'||x.version!==''&&x.versionSource==='unknown'||x.mime!==undefined&&!['image/jpeg','image/png','video/mp4'].includes(x.mime)||x.video===true&&x.mime!=='video/mp4')throw new Error('Version item');});
              }
              complete(Object.assign({ status: 'ok' }, response));
            } else if(request.kind==='outfit'){
              fields(response,['kind','req','id','offset','total','items','next']);
              if(response.kind!=='outfit'||response.id!==request.id||response.offset!==request.offset||!Number.isInteger(response.total)||response.total<0||response.total>100||!Array.isArray(response.items)||response.items.length!==Math.min(6,Math.max(0,response.total-response.offset))||response.next!==(response.offset+response.items.length<response.total?response.offset+response.items.length:null))throw new Error('Outfit list bounds');
              const keys=new Set();response.items.forEach(item=>{fields(item,['key','name','hasIcon']);if(typeof item.key!=='string'||!/^[a-f0-9]{32}$/.test(item.key)||keys.has(item.key)||typeof item.name!=='string'||!item.name.length||item.name.length>64||/[\u0000-\u001f\u007f]/.test(item.name)||typeof item.hasIcon!=='boolean')throw new Error('Outfit item');keys.add(item.key);});
              complete(Object.assign({status:'ok'},response));
            } else if (request.kind === 'metadata') {
              fields(response,['kind','req','id','availability','rows']);
              if (response.kind !== 'metadata' || response.id !== request.id) throw new Error('Metadata bounds');
              validateMetadata(response);
              complete({status:'ok',availability:response.availability,rows:response.rows});
            } else if (!request.image) {
              const reference=request.kind==='reference',live=request.kind==='live',motion=request.kind==='motion',media=live||motion,icon=request.kind==='icon',exported=request.kind==='export',original = request.kind === 'original',full=original||exported||media||reference;
              const mediaFields = ['kind','req','id','size','sha256','mime'];
              if (request.startOffset !== undefined) mediaFields.push('offset');
              fields(response, icon?[...mediaFields,'key','source']:exported?[...mediaFields,'exifApplied','rotation']:motion&&request.rotation?[...mediaFields,'rotation']:mediaFields);
              if (response.kind !== (reference?'reference':media?request.kind:icon?'icon':exported?'export':original ? 'original' : 'photo') || response.id !== request.id || !(reference?['image/jpeg','image/png','image/webp','image/heic','image/heif'].includes(response.mime):live?response.mime==='application/x-livp':motion?response.mime==='video/mp4':icon?response.mime==='image/png':full ? ['image/jpeg','image/png'].includes(response.mime) : response.mime === 'image/jpeg') || !Number.isInteger(response.size)
                || response.size < 4 || response.size > (media?MAX_LIVE:icon?262144:full ? MAX_ORIGINAL : MAX_IMAGE) || !/^[a-f0-9]{64}$/.test(response.sha256)) throw new Error('Image header');
              if(icon){if(response.key!==request.key||!['item','category'].includes(response.source))throw new Error('Icon header');request.source=response.source;}
              if (motion && request.rotation && response.rotation !== request.rotation) throw new Error('Motion rotation header');
              if(exported){if(typeof response.exifApplied!=='boolean'||response.rotation!==request.options.rotation||response.exifApplied&&!request.options.exif||response.mime==='image/jpeg'&&response.exifApplied!==request.options.exif)throw new Error('Export header');request.exifApplied=response.exifApplied;request.rotation=response.rotation;}
              const partial = request.photoRetry?.partial;
              if (request.startOffset !== undefined) {
                if (response.offset !== request.startOffset || response.offset > response.size ||
                    (partial && (response.sha256 !== partial.hash || response.mime !== partial.mime || response.size !== partial.image.length))) throw new Error('Photo continuation');
                request.windowEnd = Math.min(response.size, response.offset + PHOTO_WINDOW_BYTES);
              }
              request.mime = response.mime;
              request.image = partial ? partial.image : new Uint8Array(response.size);
              request.received = request.startOffset ?? 0; request.hash = response.sha256;
              if (partial) request.photoRetry.partial = null;
            } else {
              const icon=request.kind==='icon';fields(response, icon?['kind','req','id','key']:['kind','req','id']); const image = request.image;
              const reference=request.kind==='reference',live=request.kind==='live',motion=request.kind==='motion',exported=request.kind==='export',original = request.kind === 'original',full=original||exported||live||motion||reference;
              const signature = live?[80,75,3,4].every((x,i)=>image[i]===x):motion?image.length>=16&&[102,116,121,112].every((x,i)=>image[i+4]===x):reference&&request.mime==='image/webp'?[82,73,70,70].every((x,i)=>image[i]===x):reference&&['image/heic','image/heif'].includes(request.mime)?[102,116,121,112].every((x,i)=>image[i+4]===x):request.mime === 'image/png' ? [137,80,78,71,13,10,26,10].every((x,i)=>image[i]===x) : image[0]===255 && image[1]===216;
              if (response.kind !== 'end' || response.id !== request.id || hashHex(image,full,live||motion) !== request.hash || !signature
                || icon&&response.key!==request.key || (!full && !icon && (image[image.length-2] !== 255 || image[image.length-1] !== 217))) throw new Error('Image integrity');
              complete({ status: 'ok', id: response.id, image, mime: request.mime, sha256: request.hash, original,...(live?{live:true}:motion?{motion:true}:icon?{icon:true,key:request.key,source:request.source}:exported?{exported:true,exifApplied:request.exifApplied,rotation:request.rotation}:{}) });
            }
          } finally { plain.fill(0); }
        }, liveProfile?MAX_LIVE_TOTAL:canDownload ? MAX_DOWNLOAD_TOTAL : MAX_TOTAL);
        socket.onConnect(() => { if (stopped||connection!==epoch) return; try { if (stage !== 0) throw new Error('Stage'); stage = 1;if(!recoveringPhoto)progress('正在确认连接…');socket.write(frame(peer.sendHandshake()).buffer); } catch (_) { recordDialFailure('handshake', 'write-error'); fail(); } });
        socket.onMessage(event => { if (stopped||connection!==epoch) return; try { if (!(event.message instanceof ArrayBuffer)||(received+=event.message.byteLength)>(liveProfile?MAX_LIVE_TOTAL:canDownload?MAX_DOWNLOAD_TOTAL:MAX_TOTAL)) throw new Error('Buffer'); decoder.feed(new Uint8Array(event.message)); } catch (_) { if (stage < 2) recordDialFailure(stage === 0 ? 'tcp' : 'handshake', 'data-error'); fail(undefined,'接收到的数据校验失败。'); } });
        socket.onError(error => { if (connection === epoch) transportLost('socket-error', error); });
        socket.onClose(() => { if (connection === epoch) transportLost('socket-closed'); });
        try { socket.connect({ address: (checked.hosts||[checked.host])[index], port: checked.port }); }
        catch (error) { if (connection === epoch) transportLost('connect-threw', error); }
      } catch (error) {
        if (entropy) entropy.fill(0);
        if (connection !== epoch) return;
        recordDialFailure('setup', 'exception', error);
        fail('C01');
      }
    } });
  };
  try {
    checked = parseGalleryQr(JSON.stringify(config));liveProfile=checked.type==='NikkiSyncLocalGalleryLive';canDownload=liveProfile||checked.type==='NikkiSyncLocalGalleryDownload';key=Uint8Array.from(checked.key.match(/../g).map(x=>parseInt(x,16)));checked.key=null;config=null;
    if(typeof wxApi.getRandomValues!=='function'||typeof wxApi.createTCPSocket!=='function')throw new Error('Missing secure API');
    expiresAt=Date.parse(checked.expiresAt);scheduleDeadline();dial(false);
  } catch (_) { fail('C01'); }
  return channel;
}
module.exports = { parseGalleryQr, galleryPrologue, connectGallery, createGalleryDecoder, encode, decode, fields, hashHex, validateBrowseQuery,validateExportOptions, MAX_IMAGE, MAX_TOTAL, MAX_ORIGINAL, MAX_DOWNLOAD_TOTAL,MAX_LIVE,MAX_LIVE_TOTAL,MAX_REQUESTS,MAX_BROWSE_REQUESTS,LEGACY_GALLERY_ITEMS,MAX_GALLERY_ITEMS,MAX_EXTENDED_BROWSE_REQUESTS,CONNECTED_SESSION_MS,PHOTO_WINDOW_BYTES,isBrowseRequest };
