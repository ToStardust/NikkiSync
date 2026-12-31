import test from'node:test';import assert from'node:assert/strict';import{randomBytes}from'node:crypto';import{clientApi}from'../wechat-crypto-spike/client-api.mjs';
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
const config=()=>({type:'NikkiSyncLocalGalleryLive',version:1,resume:1,deletion:1,host:'192.168.1.2',port:32123,key:randomBytes(32).toString('hex'),sessionId:randomBytes(16).toString('hex'),expiresAt:new Date(Date.now()+600000).toISOString()});
function fixture(){const events={},messages=[],progress=[];const wx={getRandomValues:o=>o.success({randomValues:Uint8Array.from(randomBytes(64)).buffer}),createTCPSocket:()=>({onConnect:f=>events.connect=f,onMessage:f=>events.message=f,onError:f=>events.error=f,onClose:f=>events.close=f,connect(){},write(){},close(){}})};
 const channel=clientApi('gallery-channel').connectGallery(wx,config(),{failed:m=>messages.push(m),progress:m=>progress.push(m)});return{events,messages,progress,channel};}
test('TCP failure is distinct from key verification and never echoes raw network diagnostics',()=>{
 const f=fixture();try{f.events.error({errMsg:'private address and raw system text'});assert.match(f.messages[0],/C02/);assert.doesNotMatch(f.messages[0],/private|192\.168/);}finally{f.channel.close()}
});
test('a closed socket after TCP connect reports handshake phase, not a completed session',()=>{
 const f=fixture();try{f.events.connect();f.events.close();assert.match(f.messages[0],/C03/);assert.ok(f.progress.includes('正在确认连接…'));}finally{f.channel.close()}
});
test('missing secure platform APIs are reported before attempting TCP',()=>{
 let message;const c=clientApi('gallery-channel').connectGallery({},config(),{failed:m=>message=m});try{assert.match(message,/C01/);}finally{c.close()}
});

const root=new URL('../../apps/wechat-mini-program/miniprogram/',import.meta.url)
function pageFixture(real=false){
 const sockets=[],callbacks=[],timers=new Map()
 let page,seq=0
 const wx={
   getRandomValues:o=>o.success({randomValues:Uint8Array.from(randomBytes(64)).buffer}),
   createTCPSocket:()=>{
     const e={};sockets.push(e)
     return {onConnect:f=>e.connect=f,onMessage:f=>e.message=f,onError:f=>e.error=f,onClose:f=>e.close=f,connect(){},write(){},close(){}}
   }
 }
 const channel={close(){},resume(){this.retries=(this.retries||0)+1;return true},suspend(){return true}}
 runInNewContext(readFileSync(new URL('pages/local-gallery/index.js',root),'utf8'),{
   wx,Date,Uint8Array,Page:p=>page=p,setTimeout:fn=>{timers.set(++seq,fn);return seq},clearTimeout:i=>timers.delete(i),
   require:name=>{
     if(name.includes('connection-guidance'))return clientApi('connection-guidance')
     if(name.includes('gallery-channel'))return {connectGallery:(w,c,h)=>{
       callbacks.push(h);return real?clientApi('gallery-channel').connectGallery(w,c,h):channel
     }}
     return {}
   }
 })
 page.setData=(data,done)=>{Object.assign(page.data,data);done?.()}
 page.onLoad();page.onShow();page.loadPage=()=>{};page.scheduleRefresh=()=>{}
 return {page,channel,callbacks,timers,sockets}
}
for(const [raw,category,tip] of [
 ['connect:fail EACCES','permission',/微信.*本地网络/],
 ['没有本地网络权限','permission',/微信.*本地网络/],
 ['ENETUNREACH','unreachable',/热点/],
 ['connect:fail ECONNREFUSED','refused',/端口/],
 ['connect:fail ETIMEDOUT','timeout',/隔离/],
 ['unknown','unknown',/自查/]
])test('real socket error reaches the gallery safely · '+raw,t=>{
 const {page,sockets}=pageFixture(true);t.after(()=>page.onUnload())
 const qr=config();page.connect(qr)
 sockets[0].error({errno:-12345,errMsg:raw+' secret 192.168.1.2 '+qr.key})
 assert.equal(page.data.connectionDiagnostic,'C02')
 assert.equal(page.data.connectionReason,category)
 assert.match(page.data.message,tip)
 assert.doesNotMatch(JSON.stringify(page.data),/secret|192\.168|-12345|[a-f0-9]{64}|防火墙已阻止/)
 assert.equal(page.data.resumeAvailable,false)
})
test('legacy messages, timer timeouts, mixed routes and late callbacks cannot overwrite a new connection',t=>{
 const {page,callbacks}=pageFixture();t.after(()=>page.onUnload())
 page.connect({});callbacks[0].failed('连接已关闭（C02：secret）。192.168.1.2')
 assert.equal(page.data.connectionReason,'unknown')
 assert.doesNotMatch(JSON.stringify(page.data),/secret|192\.168/)
 page.connect({});callbacks[1].failed('unsafe',{phase:'C02',attempts:[{phase:'tcp',event:'timeout'}]})
 assert.equal(page.data.connectionReason,'timeout')
 page.connect({});callbacks[2].failed('unsafe',{phase:'C02',attempts:[{phase:'tcp',reason:'timeout'},{phase:'tcp',reason:'refused'}]})
 assert.equal(page.data.connectionReason,'mixed')
 page.connect({});callbacks[3].failed('C02',{phase:'C03',attempts:[{phase:'tcp',reason:'permission'}]})
 assert.equal(page.data.connectionDiagnostic,'C03')
 assert.doesNotMatch(page.data.message,/权限/)
 page.connect({});callbacks[4].ready({resume:true})
 callbacks[0].failed('C02 secret');assert.equal(page.data.connected,true)
 assert.equal(page.data.connectionDiagnostic,'')
 assert.equal(page.data.connectionReason,'')
})
test('a suspended session preserves selections, stops retry storms on denied permission and clears guidance after recovery',t=>{
 const {page,callbacks,channel}=pageFixture();t.after(()=>page.onUnload())
 page.connect({});const hooks=callbacks[0];hooks.ready({resume:true})
 page._selected.add('asset')
 hooks.disconnected({phase:'C02',attempts:[{phase:'tcp',reason:'permission'}]})
 assert.equal(page.data.connectionReason,'permission')
 assert.equal(page.data.resumeAvailable,true)
 assert.ok(!page._resumeTimer)
 page.resumeConnection();page.resumeConnection();assert.equal(channel.retries,1)
 hooks.ready({resume:true});assert.equal(page.data.connectionDiagnostic,'')
 assert.ok(page._selected.has('asset'))
 hooks.failed('连接已过期，请在电脑生成新浏览码。')
 assert.equal(page.data.resumeAvailable,false);assert.match(page.data.message,/过期.*新/)
 assert.equal(page.data.connectionDiagnostic,'')
 page.resumeConnection();assert.equal(channel.retries,1)
})
test('old phones and malformed callbacks get safe generic instructions and both UI entry points offer recovery',t=>{
 const {page,callbacks}=pageFixture();t.after(()=>page.onUnload())
 page.connect({});callbacks[0].failed('C02: token=secret',{attempts:[null,{phase:'tcp',reason:'__proto__'}]})
 assert.equal(page.data.connectionReason,'unknown');assert.doesNotMatch(JSON.stringify(page.data),/secret/)
 page.connect({});callbacks[1].failed('raw secret 10.0.0.1')
 assert.doesNotMatch(page.data.message,/secret|10\.0/);assert.match(page.data.message,/扫码/)
 const wxml=readFileSync(new URL('pages/local-gallery/index.wxml',root),'utf8')
 assert.match(wxml,/connectionTitle/)
 assert.match(wxml.slice(wxml.indexOf('class="connection-sheet"'),wxml.indexOf('class="viewer ')),/bindtap="resumeConnection"/)
})
