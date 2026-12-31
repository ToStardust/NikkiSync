/** Home only. The QR images are real connection controls, never decorative artwork. */
export const connectionCss = `
#desktop-subtitle:empty,.channel-note:empty,#android-paired:not([hidden])+.pairing-hint{display:none}
.workspace:has([data-page="connect"]:not([hidden])){margin:0 auto;padding:24px 32px}
.page-header:has(#desktop-subtitle:empty){align-items:center;margin-bottom:20px}
.page-header:has(#desktop-subtitle:empty) .chip{margin:0;font-size:13px;color:#397459}
.page-header:has(#desktop-subtitle:empty) .chip[data-state=offline]{color:#85502c}
.library-overview{display:flex;align-items:center;gap:17px;border-radius:23px;padding:22px 26px;margin-bottom:24px}
.library-icon{width:52px;height:52px;border-radius:17px;background:var(--tint);color:var(--accent);display:grid;place-items:center}
.library-icon .icon{width:26px;height:26px}
.library-label,.library-caption,.device-summary,.library-number span{font-size:13px;color:var(--secondary)}
.library-number{display:flex;gap:10px;align-items:baseline}
.library-number b{font:600 42px/1.19 "Segoe UI",sans-serif;letter-spacing:-1px;font-variant-numeric:tabular-nums}
.device-summary{margin-left:auto;border-left:1px solid var(--line);padding:7px 0 7px 22px}
.device-summary b{font-size:17px;color:var(--text);margin:0 4px 0 9px}
.device-summary .icon{color:var(--accent)}
.library-overview .organizer-indicator{margin:0;width:auto;max-width:33%;white-space:normal}
.library-overview .organizer-indicator:disabled{display:none}
.section-heading,.connection-tools{display:flex;align-items:center;justify-content:space-between;gap:10px}
.section-heading{margin-bottom:14px}
.section-heading h2{font-size:18px}
.network-hint,.connection-tools button,.channel-link{display:inline-flex;align-items:center;gap:8px;color:var(--secondary);font-size:13px}
.network-hint .icon,.connection-tools .icon,.channel-link .icon{width:17px;height:17px}
.connection-grid{align-items:stretch}
.connection-grid>.connection-card{padding:22px 22px 15px}
.connection-grid .channel-top{justify-content:flex-start;gap:13px;margin:0}
.channel-top>div>span{display:block;color:var(--secondary);font-size:12px}
.channel-top h2{font-size:18px;letter-spacing:0}
.channel-icon.wechat{color:#397459;background:#eaf5ee}
.channel-top~.channel-description{min-height:24px;font-size:14px;margin:15px 0 5px}
#renew,#wechat-start{font-size:14px;min-height:44px;border-radius:15px;gap:8px}
#renew .icon,#wechat-start .icon{width:19px;height:19px}
.channel-link,.wechat-entry-code summary,.connection-tools button{border:none;background:transparent;min-height:38px;padding:7px 10px;border-radius:13px;font-weight:600;color:var(--accent);cursor:pointer}
.channel-link,.wechat-entry-code{align-self:center;margin-top:6px}
.wechat-entry-code summary{font-size:13px;text-align:center;list-style:none;line-height:24px}
.wechat-entry-code summary::after{content:'⌄';margin-left:6px}
.wechat-entry-code[open] summary::after{content:'⌃'}
.wechat-entry-code img{display:block;width:210px;max-width:100%;height:auto;margin:8px auto;border-radius:14px}
.wechat-entry-code p,.first-pairing p{font-size:12px}
.first-pairing{margin:6px 0}
.connection-tools{border-top:1px solid var(--line);margin-top:18px;padding-top:10px}
.channel-link:hover,.wechat-entry-code summary:hover,.connection-tools button:hover{background:var(--tint)}
body:has(#android-first-pairing:not([hidden])) .library-overview{padding-block:10px;margin-bottom:12px}
body:has(#android-first-pairing:not([hidden])) .library-caption{display:none}
@media(min-width:540px) and (max-width:940px){
  .workspace:has([data-page="connect"]:not([hidden])){padding:18px 20px}
  .connection-grid:not(.app-only-grid){grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
  .connection-grid>.connection-card{padding:16px 16px 10px}
  .channel-top~.channel-description{font-size:13px;min-height:44px;margin:9px 0 0}
  .library-overview{padding:16px 20px;margin-bottom:16px}
}
@media(max-width:760px),(max-height:580px){
  .app-shell{display:block}
  .sidebar{position:static;height:auto;padding:4px 10px}
  .sidebar .brand,.sidebar-footer{display:none}
  .navigation{display:flex;margin:0;gap:4px;justify-content:space-between;flex-wrap:wrap}
  .nav-item{min-height:36px;padding:6px 9px;gap:6px;flex:none}
  .workspace:has([data-page="connect"]:not([hidden])){padding:12px 18px}
  .page-header:has(#desktop-subtitle:empty){margin-bottom:10px}
  .page-header:has(#desktop-subtitle:empty) h1{font-size:22px}
  .page-header:has(#desktop-subtitle:empty) .chip{font-size:12px;padding:5px 10px}
  .library-overview{border-radius:16px;gap:12px;margin-bottom:12px;padding:13px 17px;flex-wrap:wrap}
  .library-caption{display:none}
  .library-number b{font-size:29px}
  .device-summary{padding-left:12px}
  .section-heading{flex-direction:row;align-items:center;margin-bottom:8px}
  .section-heading h2,.channel-top h2{font-size:16px}
  .network-hint{font-size:12px}
  .connection-grid>.connection-card{padding:12px 14px 8px;border-radius:17px}
  .channel-icon{width:38px;height:38px}
  .channel-top~.channel-description{min-height:40px;margin:5px 0 0;font-size:12px}
  #renew,#wechat-start{min-height:38px;margin-top:5px;padding-block:8px}
  .channel-link,.wechat-entry-code{margin-top:1px}
  .connection-tools{margin-top:10px;padding-top:4px}
  .connection-tools button{padding-inline:5px}
}
@media(max-width:539px){
  .library-overview .organizer-indicator{max-width:100%}
  .library-icon{display:none}
  .connection-grid{grid-template-columns:1fr}
  .section-heading,.connection-tools{flex-wrap:wrap}
  .nav-item{padding-inline:5px}
}
`
