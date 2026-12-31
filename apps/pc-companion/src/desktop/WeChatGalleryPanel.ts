import { desktopIcon as icon } from './DesktopIcons.js'

export function renderWeChatPanel(firstRun: boolean): string {
  return `<section class="connection-card glass" aria-labelledby="wechat-entry-title">
    <div class="channel-top"><span class="channel-icon wechat">${icon('wechat')}</span><div><h2 id="wechat-entry-title">微信小程序</h2><span>iPhone · Android</span></div></div>
    <p class="channel-description">用小程序扫描电脑连接码，保存照片与视频。</p>
    <button id="wechat-start" class="secondary channel-action" aria-haspopup="dialog">${icon('scan')}显示连接码</button>
    <details id="wechat-entry-code" class="wechat-entry-code"${firstRun?' open':''}>
      <summary>首次使用？打开小程序码</summary>
      <img id="wechat-entry-image" src="/wechat-entry.png" alt="大喵相机助手微信小程序码" width="220" height="220">
      <p class="channel-note">① 用微信扫一扫打开小程序。<br>② 点「显示连接码」，在小程序内扫码连接电脑。连接码 10 分钟内有效。</p>
    </details>
    <p id="wechat-summary" class="channel-note" aria-live="polite"></p>
  </section>`
}
export const wechatPanelHtml = renderWeChatPanel(true)
export const wechatDialogHtml = `<div id="wechat-modal" class="modal" hidden><section class="dialog" role="dialog" aria-modal="true" aria-labelledby="wechat-title" aria-describedby="wechat-description"><div class="dialog-header"><h2 id="wechat-title">连接微信小程序</h2><button id="wechat-close" class="icon-button" aria-label="收起二维码，保持连接">${icon('close')}</button></div><p id="wechat-description" class="dialog-description">先打开「大喵相机助手」小程序，<br>在小程序内扫描下方连接码。手机和电脑需在同一局域网。<br>遇到 C02 请检查微信本地网络权限，或打开连接自查。</p><div id="wechat-qr" class="qr"></div><p id="wechat-state" class="dialog-status" role="status"></p><p id="wechat-expiry" class="dialog-meta"></p><button id="wechat-connection-help" class="secondary dialog-action">C02 · 连接自查</button><button id="wechat-renew" class="primary dialog-action">生成新连接二维码</button><button id="wechat-organizer" class="secondary dialog-action">收起二维码，前往最近删除</button><button id="wechat-stop" class="secondary dialog-action">结束微信连接</button><p class="dialog-note">收起二维码后仍保持连接，可以进入“最近删除”确认手机申请。<br>重新生成、结束连接或到期后需重新扫码。请勿转发二维码。</p></section></div>`
export const wechatPanelScript=`(()=>{
 const token=document.querySelector('meta[name="nikkisync-desktop-token"]').content;
 const entry=document.querySelector('#wechat-entry-code'),entryKey='momo.wechat-entry.seen.v1';
 function rememberEntry(){if(entry)entry.open=false;try{localStorage.setItem(entryKey,'1')}catch{}}
 if(entry){try{if(localStorage.getItem(entryKey)==='1')entry.open=false}catch{}entry.addEventListener?.('toggle',()=>{if(!entry.open)rememberEntry()});}
 const modal=document.querySelector('#wechat-modal'),qr=document.querySelector('#wechat-qr'),state=document.querySelector('#wechat-state'),expiry=document.querySelector('#wechat-expiry'),start=document.querySelector('#wechat-start'),renew=document.querySelector('#wechat-renew');
 let generation=0,timer,until,polling=false,svg='',sessionState='idle',creating=false;
 class PortUnavailable extends Error {}
 const api=async(method,path)=>{
  const r=await fetch('/api/wechat/'+path,{method,headers:{'X-NikkiSync-Desktop-Token':token}});
  if(r.status===409&&method==='POST'){
   const detail=await r.json();
   if(detail.error==='mini_program_port_unavailable'&&[28081,28082].includes(detail.port))
    throw new PortUnavailable('小程序端口 '+detail.port+' 暂不可用。请从托盘退出旧版助手或其他占用该端口的程序，再生成连接码。');
  }
  if(!r.ok)throw new Error('连接未能开启，请确认电脑有局域网连接及可用照片后重试');
  return r.json();
 };
 function release(){clearInterval(timer);timer=undefined;qr.replaceChildren();expiry.textContent='';svg='';until=undefined;sessionState='idle';}
 function close(){modal.hidden=true;qr.replaceChildren();window.nikkiDesktop?.closeDialog(modal);start.focus();}
 async function stop(){const current=++generation;release();start.textContent="显示连接码";close();start.disabled=true;try{await api('DELETE','session');document.querySelector('#wechat-summary').textContent='微信连接已结束';}catch{document.querySelector('#wechat-summary').textContent='结束状态暂不可用，请检查连接';}finally{if(current===generation)start.disabled=renew.disabled=false;}}
 function show(){modal.hidden=false;qr.innerHTML=sessionState==='waiting'?svg:'';window.nikkiDesktop?.openDialog(modal,document.querySelector('#wechat-close'),start);}
 async function create(){if(creating)return;creating=true;const current=++generation;release();show();start.disabled=renew.disabled=true;state.textContent='准备照片与二维码…';
  try{const data=await api('POST','session');if(current!==generation)return;svg=data.qrSvg;until=data.expiresAt;if(!modal.hidden)qr.innerHTML=svg;
   const update=async()=>{if(current!==generation||polling||document.hidden)return;polling=true;try{const value=await api('GET','status');if(current!==generation)return;
    sessionState=value.state;state.textContent=({waiting:'等待扫码',connected:'手机已连接',disconnected:'手机连接已暂停，回到小程序可自动恢复',closed:'连接已结束',expired:'连接已过期',error:'连接暂不可用'})[value.state]||'准备中';
    if(['connected','disconnected'].includes(value.state)){if(value.state==='connected')rememberEntry();qr.replaceChildren();state.textContent+='。如需重新扫码，请生成新连接码。';renew.textContent='重新扫码：生成新连接码';}
    else renew.textContent='生成新连接二维码';
    document.querySelector('#wechat-summary').textContent=state.textContent;start.textContent='查看连接状态';
    until=value.expiresAt||until;
    const seconds=Math.max(0,Math.ceil((Date.parse(until)-Date.now())/1000));expiry.textContent=value.photoCount+' 项 · 已发送 '+value.originalsSent+' 份照片/视频 · '+(value.state==='waiting'?'扫码剩余 ':'连接剩余 ')+Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
    if(['closed','expired','error'].includes(value.state)){svg='';qr.replaceChildren();clearInterval(timer);start.textContent='显示连接码';}
   }catch{if(current===generation){release();state.textContent='无法读取连接状态，请打开连接自查。'}}finally{polling=false}};
   await update();if(current===generation&&svg)timer=setInterval(update,1000);
  }catch(e){if(current===generation)state.textContent=e instanceof PortUnavailable?e.message:'连接未能开启，请确认电脑有局域网连接及可用照片后重试。'}finally{creating=false;if(current===generation)start.disabled=renew.disabled=false}}
 start.onclick=()=>svg&&Date.parse(until)>Date.now()&&!['closed','expired','error'].includes(sessionState)?show():create();renew.onclick=create;document.querySelector('#wechat-close').onclick=close;document.querySelector('#wechat-stop').onclick=stop;
 document.querySelector('#wechat-connection-help').onclick=()=>{close();document.querySelector('#open-wechat-self-check')?.click();};
 document.querySelector('#wechat-organizer').onclick=()=>{close();document.querySelector('[data-view="organizer"]')?.click();};
 modal.onclick=e=>{if(e.target===modal)void close()};document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!modal.hidden)void close()});
 window.addEventListener('pagehide',()=>{generation++;release();void fetch('/api/wechat/session',{method:'DELETE',headers:{'X-NikkiSync-Desktop-Token':token},keepalive:true})});
})();`
