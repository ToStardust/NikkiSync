// UI-only. Keep addresses, OS messages, QR contents and numeric socket errors out of setData.
const resetGuidance = {connectionDiagnostic:'',connectionReason:'',connectionTitle:''}
const steps = {
  permission:['微信的本地网络权限可能受限','在手机系统设置中找到微信，检查「本地网络」或「局域网」权限。允许后回到小程序。'],
  unreachable:['手机无法到达电脑','确认两台设备在同一局域网。也可让电脑连接这台手机的热点。切换网络或电脑地址变化后，请生成新连接码。'],
  refused:['连接请求被拒绝','确认电脑助手仍在运行，打开「微信下载照片」查看连接码。在电脑「连接自查」核对小程序端口。'],
  timeout:['等待电脑响应超时','先唤醒电脑。访客 Wi-Fi 可能隔离设备，试试手机热点，再到电脑「连接自查」检查端口和权限。'],
  mixed:['多个连接地址都未成功','检查两台设备所在网络，换过 Wi-Fi 或热点请生成新连接码。仍失败时打开电脑「连接自查」。'],
  unknown:['暂时连不上电脑','检查微信的本地网络权限，确认两台设备在同一局域网，再打开电脑「连接自查」。']
}
const phases = {
  C01:['安全接口未就绪','请更新微信，重新打开小程序后扫码。'],
  C03:['密钥握手未完成','确认扫的是自己电脑上的微信连接码。请在电脑生成新连接码后再扫码。'],
  C04:['会话确认未完成','请在电脑生成新的微信连接码后再扫码。'],
  C05:['数据校验未通过','本次连接已关闭。请在电脑生成新连接码，重新扫码。'],
  C06:['相册初始化失败','请重新打开小程序，在电脑生成新连接码后再扫码。'],
  C07:['本次连接达到请求上限','请在电脑生成新连接码后再扫码。']
}
function classify(attempts) {
  const reasons=new Set()
  if(Array.isArray(attempts))for(const item of attempts.slice(0,8)){
    if(item?.phase==='handshake')return 'mixed'
    if(item?.phase!=='tcp')continue
    if(['permission','unreachable','refused','timeout'].includes(item.reason))reasons.add(item.reason)
    else if(item.event==='timeout')reasons.add('timeout')
  }
  return reasons.size>1?'mixed':reasons.values().next().value||'unknown'
}
function connectionGuidance(message,detail,resumable=false) {
  const legacy=typeof message==='string'?message.slice(0,512):''
  if(detail?.expired===true||(!detail?.phase&&/连接已过期|连接码已过期/.test(legacy)))
    return {...resetGuidance,connectionTitle:'连接已过期',message:'连接已过期，请在电脑生成新连接码后重新扫码。'}
  const code=typeof detail?.phase==='string'&&/^C0[1-7]$/.test(detail.phase)?detail.phase:
    (legacy.match(/\bC0[1-7]\b/)||[])[0]||''
  const reason=code==='C02'?classify(detail?.attempts):''
  const [title,tip]=reason?steps[reason]:phases[code]||['连接已结束','请确认电脑助手仍在运行，生成新连接码后重新扫码。']
  const next=reason?(resumable?' 可点「重试连接」恢复原会话。':' 连接码仍有效可再扫一次，过期请生成新码。'):''
  return {connectionDiagnostic:code,connectionReason:reason,connectionTitle:title,message:tip+next}
}
module.exports={connectionGuidance,resetGuidance}
