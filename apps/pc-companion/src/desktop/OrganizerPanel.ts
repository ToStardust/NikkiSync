export const temporaryNetworkHtml=`<section class="settings-card glass" id="temporary-network"><h2>临时组网</h2><p class="hint">同一 Wi-Fi 仍无法连接、校园网隔离设备时，可让电脑开热点，手机直接连接电脑。需要电脑支持 Windows 移动热点。</p><div class="about-actions"><button id="start-hotspot" class="primary">开启临时热点</button><button id="stop-hotspot" class="secondary">结束临时组网</button><button id="hotspot-settings" class="secondary">打开系统热点设置</button></div><p id="hotspot-note" class="hint" role="status">开启后按显示的网络名称连接手机 Wi-Fi，再回到 App 扫描电脑配对码。仅首次配对需扫码。使用完请结束临时组网；连接可能中断原有 Wi-Fi。</p><p id="hotspot-credentials" class="hint" style="white-space:pre-wrap"></p></section>`;
export const organizerCss=`
.organizer-receipt{white-space:pre-line;overflow-wrap:anywhere}
.organizer-indicator{margin-top:20px;justify-content:space-between}.organizer-badge{margin-left:auto;min-width:22px;padding:1px 6px;border-radius:20px;background:var(--primary);font-size:11px;text-align:center}
.organizer-intro{padding:20px 24px;border-radius:22px;margin-bottom:20px}.organizer-intro p{font-size:12px;line-height:1.9;color:var(--secondary)}.organizer-intro h2{font-size:16px;margin-bottom:8px}
.organizer-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:12px;margin-top:14px}.organizer-toolbar button{min-height:42px}.organizer-toolbar p{flex:1;min-width:180px;margin:0}.organizer-results{margin-bottom:16px;padding:14px 20px;border-radius:18px;font-size:12px;color:var(--secondary)}.organizer-results summary{cursor:pointer}.organizer-results p{line-height:1.7;overflow-wrap:anywhere;margin-top:8px}
.organizer-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:12px;align-items:start}
.organizer-tile{min-width:0;border-radius:18px;overflow:hidden;background:var(--surface);border:1px solid var(--border)}.organizer-picture{position:relative;aspect-ratio:1;background:var(--tint);display:grid;place-items:center;color:var(--secondary);overflow:hidden}.organizer-picture img{width:100%;height:100%;object-fit:cover;position:absolute;inset:0}.organizer-state{position:absolute;bottom:10px;left:10px;right:10px;padding:6px 10px;border-radius:16px;background:#fffcf7dd;backdrop-filter:blur(12px);font-size:11px;color:var(--accent-dark)}.organizer-body{padding:12px}.organizer-body strong{font-size:12px;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.organizer-body .hint{font-size:11px;line-height:1.6;margin:6px 0}.organizer-body details{font-size:11px;color:var(--secondary);margin:10px 0}.organizer-body summary{cursor:pointer}.organizer-body details p{overflow-wrap:anywhere;margin-top:6px}.organizer-actions{display:flex;flex-wrap:wrap;gap:6px}.organizer-actions button{flex:1;min-height:36px;padding:8px;font-size:11px}.organizer-empty{padding:50px 20px;text-align:center;color:var(--secondary)}
`;
export const organizerHtml=`<section id="organizer-panel"><div class="organizer-intro glass"><h2>手机整理 · 最近删除 <span id="organizer-count"></span></h2><p>手机标记 → 电脑确认 → 手机在线核对后移入回收站。可从 Windows 回收站恢复，手机已保存照片不受影响。</p><p>小程序请保持在前台连接。断线或换新码后，尚未执行的申请会取消，原因可在下方查看。App 新版整批核对完成后可关闭 App，电脑继续处理。开始回收后请从 Windows 回收站恢复。</p><div class="organizer-toolbar"><button id="organizer-approve-all" class="primary" disabled>全选并移入回收站</button><p id="organizer-availability"></p></div><p id="organizer-note" role="status" aria-live="polite"></p></div><details id="organizer-results" class="organizer-results glass" hidden></details><details id="organizer-completed" class="organizer-results glass" hidden></details><details id="organizer-cancellations" class="organizer-results glass" hidden></details><div id="organizer-list" class="organizer-grid"></div></section>`;
export const organizerScript=`
(()=>{
const list=document.querySelector('#organizer-list'),note=document.querySelector('#organizer-note');if(!list)return;
let busy=false,loading=false,last='',items=[],revision=0;const previewCache=new Map();const previewObservers=[];let controls=[];
const activeStates=['preparing','pending','confirming','queued','checking','executing'],processingStates=['queued','checking','executing'];
const bulk=document.querySelector('#organizer-approve-all'),availability=document.querySelector('#organizer-availability'),results=document.querySelector('#organizer-results');
const cancellations=document.querySelector('#organizer-cancellations');
const token=document.querySelector('meta[name="nikkisync-desktop-token"]')?.content||'';
async function request(action,body){const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000);try{const response=await fetch('/api/organizer'+action,{signal:controller.signal,method:body?'POST':'GET',headers:{'x-nikkisync-desktop-token':token,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});if(!response.ok)throw Error();return await response.json();}finally{clearTimeout(timer);}}
function eligible(){return items.filter(item=>item.state==='pending'&&item.online).slice(0,500);}
function preparingOnline(){return items.some(item=>item.state==='preparing'&&item.online);}
function verificationNote(modern){return modern?'手机只需为本批在线核对一次，核对完成后可关闭 App。':'请保持手机 App 或小程序在前台连接，核对后执行。小程序断线后未开始的申请会取消。';}
function previewKey(item){return item.id+':'+(item.previewVersion||'legacy');}
function previewUrl(item){
 const key=previewKey(item),cached=previewCache.get(key);if(cached)return cached.promise;
 const entry={url:null,promise:null};entry.promise=fetch('/api/organizer/preview?id='+encodeURIComponent(item.id),{headers:{'x-nikkisync-desktop-token':token}}).then(response=>{if(!response.ok)throw Error();return response.blob();}).then(blob=>{if(previewCache.get(key)!==entry)throw Error();entry.url=URL.createObjectURL(blob);return entry.url;}).catch(error=>{if(previewCache.get(key)===entry)previewCache.delete(key);throw error;});previewCache.set(key,entry);return entry.promise;
}
function updateControls(){bulk.disabled=busy||preparingOnline()||!eligible().length;for(const update of controls)update();}
function renderReminders(section,records,title,description,buttonText){
 section.replaceChildren();section.hidden=!records.length;if(!records.length)return;
 const summary=document.createElement('summary');summary.textContent=title;section.append(summary);
 for(const item of records){
  const line=document.createElement('p');line.className='organizer-receipt';
  const names=item.state==='recycled'?item.files.map(file=>(file.folder?file.folder+'/':'')+file.name).join('、'):item.files[0]?.name;
  line.textContent=(names||'照片')+' · '+item.message;section.append(line);
 }
 const help=document.createElement('p');help.textContent=description;section.append(help);
 const clear=document.createElement('button');clear.className='secondary';clear.textContent=buttonText;
 clear.onclick=async()=>{
  if(busy)return;busy=true;revision++;updateControls();
  try{render(await request('/dismiss',{ids:records.map(item=>item.id)}));}
  catch{note.textContent='未能移除提示，请稍后重试。';}
  finally{busy=false;updateControls();}
 };
 section.append(clear);
}
function render(value){const stamp=JSON.stringify(value.items);if(stamp===last)return;last=stamp;items=value.items;controls=[];const needed=new Set(items.filter(item=>activeStates.includes(item.state)).map(previewKey));for(const [id,entry] of previewCache)if(!needed.has(id)){if(entry.url)URL.revokeObjectURL(entry.url);previewCache.delete(id);}for(const observer of previewObservers)observer.disconnect();previewObservers.length=0;list.replaceChildren();
const pending=value.items.filter(item=>activeStates.includes(item.state));document.querySelector('#organizer-count').textContent=pending.length?'('+pending.length+')':'';
const ready=eligible().length,offline=pending.filter(item=>!item.online&&!processingStates.includes(item.state)).length,confirming=pending.filter(item=>item.state==='confirming').length,processing=pending.filter(item=>processingStates.includes(item.state)).length,preparing=pending.filter(item=>item.state==='preparing'&&item.online).length;
bulk.textContent=preparing?'正在核对关联文件（'+preparing+' 张）':ready?'全选并移入回收站（'+ready+' 张）':'全选并移入回收站';
const verified=processing>0&&pending.filter(item=>processingStates.includes(item.state)).every(item=>item.batchVerified);
availability.textContent=preparing?'正在核对 '+preparing+' 张照片的关联文件，全部核对完成后可一键确认。':ready?'可确认 '+ready+' 张'+(offline?' · '+offline+' 张等待手机连接':''):(processing?'正在处理 '+processing+' 张，'+(verified?'本批已核对，无需继续保持手机连接。':'请保持手机 App 打开，无需重复点击。'):offline?'请先打开手机 App 并连接当前电脑，再确认删除。':confirming?'已确认的照片正在等待手机核对，请保持 App 打开。':'暂无可确认的待删除照片。');
note.textContent=pending.length?'剩余 '+pending.length+' 张'+(processing?' · 其中 '+processing+' 张正在核对或移入回收站':'')+' · 结果自动更新。':'暂无待确认的删除记录。';
const badge=document.querySelector('#organizer-nav-count');badge.hidden=!pending.length;badge.textContent=String(pending.length);
// Terminal records are reminders, never approval tiles.
const failures=value.items.filter(item=>['failed','changed'].includes(item.state)).reverse();
const recycled=value.items.filter(item=>item.state==='recycled').reverse();
const indicator=document.querySelector('#open-organizer');indicator.disabled=!pending.length&&!failures.length&&!recycled.length;
indicator.textContent=pending.length?'待删除 '+pending.length+' 张 · 前往核对 →':failures.length?failures.length+' 项未完成 · 查看结果 →':recycled.length?'已回收 '+recycled.length+' 张 · 查看结果 →':'暂无待删除照片';
if(recycled.length||failures.length)note.textContent+=' 最近记录中已回收 '+recycled.length+' 张，未完成 '+failures.length+' 张。';
renderReminders(results,failures,'有 '+failures.length+' 项未完成处理 · 展开查看原因和文件结果','请先核对原位置与电脑回收站，再重新同步和选择。不会自动重试。移除提示只整理当前显示的记录。','移除失败提示');
renderReminders(document.querySelector('#organizer-completed'),recycled,'已回收 '+recycled.length+' 张 · 展开查看关联文件','如需恢复，请打开 Windows 回收站。移除提示不影响回收站中的文件。','移除已回收提示');
const ended=value.items.filter(item=>item.sessionCancelled).slice(-10).reverse();
renderReminders(cancellations,ended,'最近 '+ended.length+' 项小程序删除申请因连接结束而取消','如需删除，请在新连接里重新选择照片并提交申请。','移除取消提示');
const shown=pending;
if(!shown.length){const empty=document.createElement('p');empty.className='organizer-empty';empty.textContent='在手机选择待删除照片，连接后会显示在这里。';list.append(empty);}
for(const item of shown){
 const card=document.createElement('article');card.className='organizer-tile';const picture=document.createElement('div');picture.className='organizer-picture';picture.textContent='照片预览';card.append(picture);
 if(activeStates.includes(item.state)){const preview=document.createElement('img');preview.alt='待删除照片预览';preview.loading='lazy';preview.decoding='async';preview.style.visibility='hidden';picture.append(preview);const retry=document.createElement('button');retry.className='secondary';retry.textContent='重试预览';retry.hidden=true;picture.append(retry);
 const loadPreview=()=>{retry.hidden=true;return previewUrl(item).then(url=>{if(preview.isConnected)preview.src=url;}).catch(()=>{if(preview.isConnected)retry.hidden=false;});};preview.onload=()=>{preview.style.visibility='visible';retry.hidden=true;};preview.onerror=()=>{preview.style.visibility='hidden';previewCache.delete(previewKey(item));retry.hidden=false;};retry.onclick=()=>{previewCache.delete(previewKey(item));void loadPreview();};
 if(typeof IntersectionObserver==='function'){const observer=new IntersectionObserver(entries=>{if(entries.some(entry=>entry.isIntersecting)){observer.disconnect();void loadPreview();}},{rootMargin:'200px'});previewObservers.push(observer);observer.observe(preview);}else void loadPreview();}
 const phase=(item.state==='preparing'&&item.online)||item.state==='checking'?'正在核对关联文件':item.state==='queued'?'已核对 · 排队处理中':item.state==='executing'?'正在移入回收站':null;
 const state=document.createElement('span');state.className='organizer-state';state.textContent=phase||(!item.online?(item.state==='confirming'?'等待手机重新连接':'等待手机连接'):(item.state==='confirming'?'等待手机核对':'待电脑确认'));picture.append(state);
 const body=document.createElement('div');body.className='organizer-body';card.append(body);const title=document.createElement('strong');title.textContent=item.files[0]?.name||'照片';body.append(title);
 const text=document.createElement('p');text.className='hint';text.textContent=phase?item.message:!item.online?(item.state==='confirming'?'电脑已确认。请重新连接手机并保持 App 打开，核对后才会移入回收站。':'请在手机打开大喵相机助手，连接当前电脑后再确认。'):(item.state==='confirming'?'电脑已确认，等待手机核对最新取消记录。请保持 App 打开。':item.message);body.append(text);
 if(item.hardLinkCount){const links=document.createElement('p');links.className='hint';links.textContent='含硬链接：将回收同步目录内 '+item.hardLinkCount+' 个位置'+(item.hardLinksOutside?'；同步目录外 '+item.hardLinksOutside+' 个位置会保留':'')+'。';body.append(links);}
 const details=document.createElement('details'),summary=document.createElement('summary');summary.textContent='关联文件 '+item.count+' 个 · '+(item.files.reduce((sum,file)=>sum+file.size,0)/1024/1024).toFixed(1)+' MB';details.append(summary);
 for(const file of item.files){const line=document.createElement('p');line.textContent=(file.location||(file.folder?file.folder+'/':'')+file.name)+(file.hardLink?' · 硬链接':'')+' · '+(file.size/1024/1024).toFixed(1)+' MB';details.append(line);}body.append(details);
 const actions=document.createElement('div');actions.className='organizer-actions';body.append(actions);
 if(activeStates.includes(item.state))for(const approve of [true,false]){const button=document.createElement('button');button.textContent=approve?(phase||(!item.online?'请先连接手机':item.state==='confirming'?'等待手机核对':'确认移入回收站')):'取消删除';button.className=approve?'primary':'secondary';controls.push(()=>{button.disabled=busy||item.state==='executing'||(approve&&(!item.online||item.state!=='pending'));});if(approve&&!item.online&&!phase)button.setAttribute('title','打开手机 App，连接当前电脑后才可确认删除');
 button.onclick=async()=>{if(busy||item.state==='executing'||(approve&&(!item.online||item.state!=='pending')))return;if(approve&&!confirm('确认将这张照片的 '+item.count+' 个关联文件移入电脑回收站？\\n'+(item.hardLinkCount?'含硬链接，同步目录内的关联位置会一起回收。'+(item.hardLinksOutside?'同步目录外 '+item.hardLinksOutside+' 个位置会保留。':'')+'\\n':'')+verificationNote(item.batchVerification)+'\\n可从 Windows 回收站恢复。\\n'+item.files.map(file=>file.location||(file.folder?file.folder+'/':'')+file.name).join('\\n')))return;busy=true;revision++;updateControls();
 try{render(await request('/decide',{id:item.id,approve}));}catch{note.textContent='记录已变化或手机离线，请打开手机 App 并连接当前电脑后重试。';}finally{busy=false;updateControls();await refresh();}};actions.append(button);}list.append(card);
}updateControls();}
bulk.onclick=async()=>{if(busy||preparingOnline())return;const snapshot=eligible();if(!snapshot.length)return;const count=snapshot.reduce((sum,item)=>sum+item.count,0),size=snapshot.reduce((sum,item)=>sum+item.files.reduce((bytes,file)=>bytes+file.size,0),0),linked=snapshot.some(item=>item.hardLinkCount),outside=snapshot.reduce((sum,item)=>sum+(item.hardLinksOutside||0),0);
if(!confirm('确认将所选 '+snapshot.length+' 张照片及其 '+count+' 个关联文件（'+(size/1024/1024).toFixed(1)+' MB）移入电脑回收站？\\n'+(linked?'含硬链接，同步目录内的关联位置会一起回收。'+(outside?'同步目录外的硬链接会保留。':'')+'\\n':'')+'仅处理当前手机在线的待确认照片。'+verificationNote(snapshot.every(item=>item.batchVerification))+'\\n可从 Windows 回收站恢复，手机已保存照片不受影响。'))return;
busy=true;revision++;updateControls();try{const result=await request('/approve-many',{ids:snapshot.map(item=>item.id)});render(result);note.textContent='已确认 '+result.approved+' 张，等待手机核对后移入回收站。'+(result.skipped?'另有 '+result.skipped+' 张因状态变化或手机离线跳过。':'');}catch{note.textContent='批量确认未完成，请检查手机连接后刷新核对；不会自动重试删除。';}finally{busy=false;updateControls();await refresh();}};
async function refresh(){if(busy||loading||document.hidden)return;loading=true;const started=revision;try{const value=await request('');if(started===revision&&!busy)render(value);}catch{if(started===revision&&!busy)note.textContent='暂时无法读取整理记录。';}finally{loading=false;}}
setInterval(refresh,5000);refresh();
const bridge=window.chrome?.webview;
document.querySelector('#open-organizer').onclick=()=>document.querySelector('[data-view="organizer"]').click();
for(const [id,type] of [['start-hotspot','startHotspot'],['stop-hotspot','stopHotspot'],['hotspot-settings','hotspotSettings']]){const button=document.querySelector('#'+id);button.disabled=!bridge;button.onclick=()=>bridge?.postMessage({type});}
bridge?.addEventListener('message',event=>{const data=event.data;if(data.type!=='temporaryNetwork')return;document.querySelector('#hotspot-note').textContent=data.message;document.querySelector('#hotspot-credentials').textContent=data.credentials||'';document.querySelector('#start-hotspot').disabled=!!data.busy;document.querySelector('#stop-hotspot').disabled=!!data.busy;});
})();`
