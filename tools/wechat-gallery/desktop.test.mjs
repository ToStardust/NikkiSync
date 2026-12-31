import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import './windows-conversion.test.mjs';
test('changing the saved account scope revokes the active Mini Program session',async()=>{
 const {DatabaseManager}=await import('../../packages/database/dist/src/index.js');
 const {AccountSyncSettings}=await import('../../apps/pc-companion/dist/src/server/AccountSyncSettings.js');
 const {createDesktopControlServer}=await import('../../apps/pc-companion/dist/src/desktop/DesktopControlServer.js');
 const db=new DatabaseManager();db.initialize();
 const accounts=new AccountSyncSettings(db);let closed=0;
 const server=createDesktopControlServer({accounts,getStatus:()=>({service:'ready',host:'192.168.1.8',port:28080,assets:0,pairedDevices:0,firstRun:false}),createPairingUri:()=>'',qrSvg:async()=>'<svg/>',
  wechatGallery:{status:()=>({state:'connected',photoCount:0,originalsSent:0}),stop:async()=>{closed++;}}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base='http://127.0.0.1:'+server.address().port;
 try{
  const token=/name="nikkisync-desktop-token" content="([^"]+)"/.exec(await(await fetch(base)).text())[1];
  const select=uids=>fetch(base+'/api/sync-accounts',{method:'POST',headers:{'X-NikkiSync-Desktop-Token':token,'content-type':'application/json'},body:JSON.stringify({uids})});
  assert.equal((await select(['12345'])).status,200);
  assert.equal(closed,1);assert.deepEqual(accounts.selection(),['12345']);
  assert.equal((await select(['12345'])).status,200);
  assert.equal(closed,1,'submitting the same scope keeps the session');
 } finally {await new Promise(resolve=>server.close(resolve));db.close();}
});
test('renewed gallery QR uses the current network instead of the startup address',async()=>{
 const {WeChatGalleryService}=await import('../../apps/pc-companion/dist/src/wechat/WeChatGalleryService.js');
 let host='192.168.137.1';const hosts=[],qrHosts=[];
 const service=new WeChatGalleryService({host:()=>host,snapshot:async()=>({count:0}),reservePort:async()=>28081,
  qrSvg:async payload=>{qrHosts.push(JSON.parse(payload).host);return '<svg/>';},
  listen:async config=>{hosts.push(config.host);return {port:config.port,stop:async()=>{}};}});
 try{
  await service.start();await service.stop();host='10.1.4.35';await service.start();
  assert.deepEqual(hosts,['192.168.137.1','10.1.4.35']);assert.deepEqual(qrHosts,hosts);
 }finally{await service.stop();}
});
test('only the current QR address match is available to local checks, including alternate adapters',async()=>{
 const {WeChatGalleryService}=await import('../../apps/pc-companion/dist/src/wechat/WeChatGalleryService.js');
 const service=new WeChatGalleryService({host:'192.168.1.7',hosts:()=>['10.1.2.3'],snapshot:async()=>({count:0}),
  qrSvg:async()=>'<svg/>',listen:async config=>({port:config.port,stop:async()=>{}})});
 try{
  assert.equal(service.matchesCurrentAddress('192.168.1.7'),undefined);
  await service.start();
  assert.equal(service.matchesCurrentAddress('192.168.1.7'),true);
  assert.equal(service.matchesCurrentAddress('10.1.2.3'),true);
  assert.equal(service.matchesCurrentAddress('192.168.2.7'),false);
  assert.equal(service.matchesCurrentAddress(''),undefined);
  assert.doesNotMatch(JSON.stringify(service.status()),/192\.168|10\.1\.2|host|key/i);
 }finally{await service.stop();}
 assert.equal(service.matchesCurrentAddress('192.168.1.7'),undefined);
});
test('integrated desktop QR/status/close uses local token and never exposes QR secret via status',async()=>{
 const {createDesktopControlServer}=await import('../../apps/pc-companion/dist/src/desktop/DesktopControlServer.js');
 let started=0,closed=0;
 const server=createDesktopControlServer({getStatus:()=>({service:'ready',host:'192.168.1.8',port:28080,assets:12,pairedDevices:1,firstRun:false}),createPairingUri:()=>'',qrSvg:async()=>'<svg/>',
  wechatGallery:{start:async()=>{started++;return {state:'waiting',photoCount:12,originalsSent:0,qrSvg:'<svg/>'};},status:()=>({state:'waiting',photoCount:12,originalsSent:0}),stop:async()=>{closed++;}}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base='http://127.0.0.1:'+server.address().port;
 try{
  const html=await(await fetch(base)).text();assert.match(html,/首次使用引导/);assert.match(html,/id="wechat-start"/);assert.match(html,/id="wechat-modal"/);assert.match(html,/安卓 App/);assert.equal(started,0,'rendering must not start sharing');
  const token=/name="nikkisync-desktop-token" content="([^"]+)"/.exec(html)?.[1];assert.ok(token);
  const headers={'X-NikkiSync-Desktop-Token':token};
  assert.equal((await fetch(base+'/api/wechat/session',{method:'POST'})).status,403);
  assert.equal((await fetch(base+'/api/wechat/session',{method:'POST',headers:{...headers,Origin:'https://evil.example'}})).status,403);
  assert.equal((await fetch(base+'/api/wechat/session',{method:'POST',headers})).status,200);assert.equal(started,1);
  const state=await(await fetch(base+'/api/wechat/status',{headers})).json();assert.doesNotMatch(JSON.stringify(state),/qrSvg|key|token/);
  assert.equal((await fetch(base+'/api/wechat/session',{method:'DELETE',headers})).status,200);assert.equal(closed,1);
 }finally{await new Promise(resolve=>server.close(resolve));}
});
test('PC advertises fresh bounded alternatives while status never exports connection secrets',async()=>{
 const {WeChatGalleryService}=await import('../../apps/pc-companion/dist/src/wechat/WeChatGalleryService.js');
 let alternatives=['192.168.1.8','10.1.2.3'],payload;
 const service=new WeChatGalleryService({host:'192.168.1.8',hosts:()=>alternatives,reservePort:async()=>32123,snapshot:async()=>({count:0}),
  qrSvg:async raw=>{payload=JSON.parse(raw);return '<svg/>';},listen:async()=>({port:32123,stop:async()=>{}})});
 try{await service.start();assert.deepEqual(payload.hosts,alternatives);assert.doesNotMatch(JSON.stringify(service.status()),/hosts|key|qrSvg/);
  alternatives=['192.168.1.8','10.2.3.4'];await service.start();assert.deepEqual(payload.hosts,alternatives);
  alternatives=['8.8.8.8','10.2.3.4'];await service.start();assert.deepEqual(payload.hosts,['192.168.1.8','10.2.3.4']);
 }finally{await service.stop();}
});
test('embedded gallery runtime works without reading MiniProgram source or loading node:sqlite in Bun', async()=>{
  const kit=await import('../../apps/pc-companion/dist/src/wechat/GalleryRuntime.mjs');
  assert.equal(typeof kit.createGalleryServer,'function');
  assert.equal(typeof kit.createIndexedPreviewSource,'function');
});

test('embedded fixed protocol modules use the host realm with separate cached exports',async()=>{
 const {clientApi}=await import('../../apps/pc-companion/dist/src/wechat/GalleryRuntime.mjs');
 const gallery=clientApi('gallery-channel'),noise=clientApi('noise-vendor'),wire=clientApi();
 assert.equal(clientApi('gallery-channel'),gallery);
 assert.notEqual(gallery,wire);
 assert.equal(Object.getPrototypeOf(gallery),Object.prototype,'fixed bundled code must not allocate another JavaScript VM');
 assert.equal(Object.getPrototypeOf(gallery),Object.getPrototypeOf(wire));
 assert.equal(Object.getPrototypeOf(noise),Object.getPrototypeOf(wire));
 assert.throws(()=>clientApi('unknown'));
});

test('closing the embedded protocol runtime drops its module cache without mutating issued exports',async()=>{
 const kit=await import('../../apps/pc-companion/dist/src/wechat/GalleryRuntime.mjs');
 const old=kit.clientApi(),oldPrototype=Object.getPrototypeOf(old);
 assert.equal(typeof kit.releaseProtocolRuntime,'function');
 kit.releaseProtocolRuntime();
 const fresh=kit.clientApi();
 assert.notEqual(fresh,old);assert.equal(Object.getPrototypeOf(fresh),oldPrototype);
 assert.equal(typeof old.frame,'function');
 assert.equal(typeof fresh.frame,'function');
 kit.releaseProtocolRuntime();
});
test('hiding the QR keeps the connection alive for PC approval; only explicit end disconnects',async()=>{
 const {wechatPanelScript}=await import('../../apps/pc-companion/dist/src/desktop/WeChatGalleryPanel.js');
 class Element{content='local-token';innerHTML='';hidden=true;disabled=false;textContent='';replaceChildren(){this.innerHTML='';}focus(){}}
 const elements=new Map(),el=selector=>{if(!elements.has(selector))elements.set(selector,new Element());return elements.get(selector);};
 let completePoll,connectionTimers=0,closed=0,created=0;
 runInNewContext(wechatPanelScript,{document:{querySelector:el,addEventListener(){}},window:{addEventListener(){}},Date,
  setInterval:(callback,delay)=>{if(delay===1000)connectionTimers++;return 1;},clearInterval(){},
  fetch:async(url,{method}={})=>{
   if(method==='POST'){created++;return {ok:true,json:async()=>({qrSvg:'<svg/>',expiresAt:new Date(Date.now()+600000).toISOString()})};}
   if(method==='DELETE'){closed++;return {ok:true,json:async()=>({state:'closed'})};}
   return new Promise(resolve=>{completePoll=value=>resolve({ok:true,json:async()=>value});});
  }});
 const opening=el('#wechat-start').onclick();for(let i=0;!completePoll&&i<20;i++)await Promise.resolve();assert.ok(completePoll);
 await el('#wechat-close').onclick();completePoll({state:'waiting',photoCount:3,originalsSent:0});await opening;
 assert.equal(closed,0);assert.equal(el('#wechat-modal').hidden,true);assert.equal(el('#wechat-qr').innerHTML,'');assert.equal(connectionTimers,1);
 await el('#wechat-start').onclick();assert.equal(created,1,'showing the active QR must not replace the Noise session');assert.equal(el('#wechat-qr').innerHTML,'<svg/>');
 await el('#wechat-stop').onclick();assert.equal(closed,1);assert.equal(el('#wechat-modal').hidden,true);
});
test('an already claimed QR is hidden instead of inviting a second scan, without ending the active connection',async()=>{
 const {wechatPanelScript}=await import('../../apps/pc-companion/dist/src/desktop/WeChatGalleryPanel.js');
 class Element{content='local';innerHTML='';hidden=true;disabled=false;textContent='';replaceChildren(){this.innerHTML='';}focus(){}}
 const nodes=new Map(),el=s=>{if(!nodes.has(s))nodes.set(s,new Element());return nodes.get(s)};let created=0,ended=0;
 const initialTime=Date.now();let time=initialTime;
 class PanelDate extends Date{static now(){return time;}}
 runInNewContext(wechatPanelScript,{document:{querySelector:el,addEventListener(){}},window:{addEventListener(){}},Date:PanelDate,setInterval:()=>1,clearInterval(){},fetch:async(_u,{method})=>({ok:true,json:async()=>{if(method==='POST'){created++;return{qrSvg:'<svg/>',expiresAt:new Date(initialTime+600000).toISOString()}}if(method==='DELETE'){ended++;return{state:'closed'}}return{state:'connected',photoCount:1,originalsSent:0,expiresAt:new Date(initialTime+3600000).toISOString()}}})});
 await el('#wechat-start').onclick();assert.equal(el('#wechat-qr').innerHTML,'','the initial QR key is consumed after authentication');
 assert.match(el('#wechat-expiry').textContent,/连接剩余 60:00/);
 time+=11*60*1000;
 await el('#wechat-close').onclick();await el('#wechat-start').onclick();assert.equal(created,1);assert.equal(ended,0);assert.equal(el('#wechat-qr').innerHTML,'');
 await el('#wechat-renew').onclick();assert.equal(created,2,'explicit rescan always receives a fresh key');
});
test('mini-program entry code starts expanded, remembers dismissal, and collapses after connecting',async()=>{
 const {wechatPanelScript,wechatPanelHtml}=await import('../../apps/pc-companion/dist/src/desktop/WeChatGalleryPanel.js');
 assert.match(wechatPanelHtml,/id="wechat-entry-code"[^>]+open/);
 const saved=new Map();
 function mount(){
  class Element{content='local';open=true;hidden=true;innerHTML='';textContent='';events={};addEventListener(name,fn){this.events[name]=fn}replaceChildren(){this.innerHTML=''}focus(){}}
  const nodes=new Map(),el=s=>{if(!nodes.has(s))nodes.set(s,new Element());return nodes.get(s)};
  runInNewContext(wechatPanelScript,{document:{querySelector:el,addEventListener(){}},window:{addEventListener(){}},localStorage:{getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v)},Date,setInterval:()=>1,clearInterval(){},fetch:async(_url,{method})=>({ok:true,json:async()=>method==='POST'?{qrSvg:'<svg/>',expiresAt:new Date(Date.now()+600000).toISOString()}:{state:'connected',photoCount:1,originalsSent:0}})});
  return el;
 }
 let ui=mount();assert.equal(ui('#wechat-entry-code').open,true);
 ui('#wechat-entry-code').open=false;ui('#wechat-entry-code').events.toggle();
 assert.equal(mount()('#wechat-entry-code').open,false,'manual dismissal persists');
 saved.clear();ui=mount();await ui('#wechat-start').onclick();
 assert.equal(ui('#wechat-entry-code').open,false);assert.equal(mount()('#wechat-entry-code').open,false,'successful connection persists');
 ui('#wechat-entry-code').open=true;assert.equal(ui('#wechat-entry-code').open,true,'code remains manually available');
});

test('desktop gallery is off until requested, renew stops old listener, close during snapshot cancels late start',async()=>{
  const {WeChatGalleryService}=await import('../../apps/pc-companion/dist/src/wechat/WeChatGalleryService.js');
  let built=0,stops=0,resolveSnapshot;
  const service=new WeChatGalleryService({host:'192.168.1.8',reservePort:async()=>33333,qrSvg:async()=>'<svg/>',
    snapshot:async()=>{built++;return {count:3};},
    listen:async(config,source,events)=>{events.authenticated();return {port:33333,stop:async()=>{stops++;}};}});
  assert.equal(built,0);assert.equal(service.status().state,'idle');
  const first=await service.start();assert.equal(first.photoCount,3);assert.equal(first.qrSvg,'<svg/>');
  assert.equal(service.status().state,'connected');
  assert.doesNotMatch(JSON.stringify(service.status()),/key|qrSvg|token/);
  await service.start();assert.equal(stops,1);
  await service.stop();assert.equal(stops,2);assert.equal(service.status().state,'closed');
  const delayed=new WeChatGalleryService({host:'192.168.1.8',qrSvg:async()=>'<svg/>',
    snapshot:()=>new Promise(resolve=>{resolveSnapshot=resolve;}),
    listen:async()=>{throw new Error('Must not listen after cancellation');}});
  const starting=delayed.start();for(let i=0;!resolveSnapshot&&i<10;i++)await Promise.resolve();await delayed.stop();resolveSnapshot({count:1});
  await assert.rejects(starting);assert.equal(delayed.status().state,'closed');
});
test('packaging integrates one gallery service with scanning/APK pairing, no separate node process',()=>{
  const app=readFileSync(new URL('../../apps/pc-companion/src/windows-app.ts',import.meta.url),'utf8');
  assert.match(app,/new WeChatGalleryService/);assert.match(app,/wechatGallery:/);
  assert.match(app,/await wechat\?\.stop\(\)/);
  assert.doesNotMatch(app,/spawn\([^\n]*node/);
});

test('new Mini Program codes reuse the authorized port and wait for an in-progress close', async () => {
 const { WeChatGalleryService, miniProgramPortForSyncPort } = await import('../../apps/pc-companion/dist/src/wechat/WeChatGalleryService.js');
 assert.equal(miniProgramPortForSyncPort(28080), 28081);
 assert.equal(miniProgramPortForSyncPort(28081), 28082);
 const port = miniProgramPortForSyncPort(28080);
 const payloads = [];
 let inUse = false, finishClose;
 const service = new WeChatGalleryService({
  host: '192.168.1.8', port,
  snapshot: async () => ({count: 1}),
  qrSvg: async raw => { payloads.push(JSON.parse(raw)); return '<svg/>'; },
  listen: async config => {
   assert.equal(config.port, port);
   assert.equal(inUse, false, 'the old socket must release the port before the new listener is opened');
   inUse = true;
   return { port, stop: () => new Promise(resolve => {
    finishClose = () => { inUse = false; resolve(); };
   }) };
  }
 });
 await service.start();
 const stopping = service.stop();
 const restarting = service.start();
 const wasClosed = restarting.then(() => false, () => false);
 try {
  const pending = await Promise.race([wasClosed, new Promise(resolve => setImmediate(() => resolve(true)))]);
  assert.equal(pending, true);
  finishClose();
  await stopping;
  await restarting;
  assert.deepEqual(payloads.map(payload => payload.port), [port, port]);
  assert.ok(payloads[0].sessionId !== payloads[1].sessionId && payloads[0].key !== payloads[1].key);
 } finally {
  finishClose?.();
  await Promise.allSettled([stopping, restarting]);
  const closed = service.stop();
  finishClose?.();
  await closed;
 }
});
