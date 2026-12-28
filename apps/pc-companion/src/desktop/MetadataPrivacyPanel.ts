export const metadataPrivacyHtml=`<section class="settings-card glass"><h2>在线参数解析</h2><p class="setting-help">默认关闭。经你同意后，NUAN5.PRO 提供第三方在线候补，只处理本地解码失败且参数完整的原图。服务方会收到游戏 UID、编码参数和 JPEG 前缀 MD5 校验值。若配置了其他服务，请在「了解并选择」核对实际接收方，也可在这里随时关闭。</p><div class="setting-row"><span id="metadata-online-state" class="setting-value" role="status">正在读取选择…</span><button id="metadata-online-choice" class="secondary" disabled>了解并选择</button></div><p class="setting-help"><a href="/legal/privacy" target="_blank" rel="noopener">隐私政策</a> · <a href="/legal/terms" target="_blank" rel="noopener">用户协议</a> · <a href="/legal/services" target="_blank" rel="noopener">第三方服务</a></p></section>`
export const metadataPrivacyDialog=`<div id="metadata-online-dialog" class="modal" hidden><section class="dialog" role="dialog" aria-modal="true" aria-labelledby="metadata-online-title"><h2 id="metadata-online-title">在线参数解析选择</h2><p class="dialog-description">相册文件通过局域网传输；此开关单独控制向第三方发送参数。该请求不上传完整JPEG/MP4，编码片段可能包含其他游戏信息。已发送的信息需按服务方政策处理，关闭不能撤回此前已发送内容。</p><pre id="metadata-online-recipients" class="setting-help" style="white-space:pre-wrap"></pre><p class="setting-help">NUAN5运营主体及保留期限尚待核实。可保持关闭，继续浏览和保存照片及已有参数。</p><p id="metadata-online-result" class="dialog-status" role="status"></p><div class="setting-row"><button id="metadata-online-enable" class="primary">同意并开启</button><button id="metadata-online-disable" class="secondary">关闭在线解析</button><button id="metadata-online-cancel" class="secondary">取消</button></div></section></div>`
export const metadataPrivacyScript=String.raw`(()=>{
 const token=document.querySelector('meta[name="nikkisync-desktop-token"]').content;
 const choice=document.querySelector('#metadata-online-choice'),stateText=document.querySelector('#metadata-online-state');
 const dialog=document.querySelector('#metadata-online-dialog'),enable=document.querySelector('#metadata-online-enable'),disable=document.querySelector('#metadata-online-disable'),cancel=document.querySelector('#metadata-online-cancel'),result=document.querySelector('#metadata-online-result');
 const retry=document.createElement('button'),notice=document.createElement('p');
 retry.className='secondary';retry.textContent='重新解析失败照片';retry.disabled=true;
 notice.className='setting-help';notice.setAttribute('role','status');
 choice.closest('section').append(retry,notice);
 const hint='仅复核失败的原图，按当前授权在线解析。失败后需等待 10 分钟，服务限流时可能更久。';
 retry.onclick=async()=>{
   retry.disabled=true;notice.textContent='正在检查失败记录…';
   try{
     const response=await fetch('/api/privacy/metadata',{method:'POST',headers,body:JSON.stringify({action:'retryFailed'})});
     if(!response.ok)throw new Error();
     const data=await response.json();
     notice.textContent=data.busy?'已在复核中，请保持电脑端运行。':
       (data.queued?'已加入复核 '+data.queued+' 张，请保持电脑端运行，稍后刷新手机图库。':'当前没有可立即重试的照片。')+
       (data.cooling?'另有 '+data.cooling+' 张仍在等待，请稍后再试。':'');
   }catch{notice.textContent='暂时无法重试，请检查在线解析设置和同步服务。';}
   finally{retry.disabled=!state?.enabled;}
 };
 let state,busy=false;
 const headers={'x-nikkisync-desktop-token':token,'content-type':'application/json'};
 const paint=()=>{stateText.textContent=state.queueNotice||(state.enabled?'已开启在线参数解析':'已关闭 · 使用本地解析与缓存');enable.hidden=state.enabled||state.available===false;disable.hidden=!state.enabled;
 retry.disabled=!state.enabled||state.available===false;notice.textContent=retry.disabled?'在线复核需先开启在线参数解析。':hint;};
 const close=()=>{if(!busy)window.nikkiDesktop.closeDialog(dialog);};
 const load=async()=>{try{const response=await fetch('/api/privacy/metadata',{headers});if(!response.ok)throw new Error();state=await response.json();paint();choice.disabled=false;}catch{stateText.textContent='暂时无法读取在线解析选择，请重试';choice.disabled=false;}};
 choice.onclick=async()=>{await load();if(!state)return;result.textContent=state.queueNotice||'';document.querySelector('#metadata-online-recipients').textContent=state.recipients.map(r=>(r.name==='NUAN5'?'NUAN5.PRO':r.name)+'\n'+r.endpoint+'\n发送：'+r.fields.join('、')).join('\n\n');window.nikkiDesktop.openDialog(dialog,cancel,choice);};
 const change=async enabled=>{if(busy)return;busy=true;enable.disabled=disable.disabled=cancel.disabled=true;result.textContent='正在保存选择…';try{const response=await fetch('/api/privacy/metadata',{method:'POST',headers,body:JSON.stringify({enabled,policyVersion:state.policyVersion})});if(!response.ok)throw new Error();state=await response.json();paint();result.textContent=enabled?'已开启，可在同步设置随时关闭':'已关闭，已有穿搭与相册保留';}catch{result.textContent='未能保存选择，请重试';await load();}finally{busy=false;enable.disabled=disable.disabled=cancel.disabled=false;}};
 enable.onclick=()=>change(true);disable.onclick=()=>change(false);cancel.onclick=close;
 dialog.onclick=e=>{if(e.target===dialog)close();};document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!dialog.hidden)close();});void load();
})();`
