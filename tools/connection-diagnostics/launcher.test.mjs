import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { packageDiagnostics } from './package.mjs'

function run(launcher){
  const result=spawnSync(process.env.ComSpec??'cmd.exe',['/d','/s','/c',`""${launcher}""`],{input:'\r\n',timeout:20000,windowsHide:true,windowsVerbatimArguments:true})
  if(result.error)throw result.error
  return {status:result.status,output:result.stdout.toString('utf8')+result.stderr.toString('utf8')}
}
function fixture(t){
  const parent=mkdtempSync(path.join(tmpdir(),'momo-launcher-'))
  t.after(()=>rmSync(parent,{recursive:true,force:true,maxRetries:3}))
  const dir=path.join(parent,'launcher space 中文')
  const override=process.env.MOMO_DIAGNOSTIC_TEST_DIR
  if(override){
    mkdirSync(dir)
    for(const name of ['Run_Connection_Diagnostics.cmd','Collect-ConnectionInfo.ps1'])
      copyFileSync(path.join(override,name),path.join(dir,name))
  }else packageDiagnostics(dir)
  const launcher=path.join(dir,'Run_Connection_Diagnostics.cmd')
  return {dir,launcher}
}

test('the offline kit never asks players to share private network screenshots or raw errors',()=>{
  const instructions=readFileSync(new URL('./使用说明.txt',import.meta.url),'utf8')
  const cmd=readFileSync(new URL('./Run_Connection_Diagnostics.cmd',import.meta.url),'ascii')
  assert.match(instructions,/C02/)
  assert.match(instructions,/请勿.*IP/)
  assert.doesNotMatch(instructions,/补一张图|能看到 IP 地址|完整结果文字发来/)
  assert.doesNotMatch(cmd,/send a screenshot|send the ConnectionReport/i)
})

test('the shipped CMD launcher actually runs the collector and reaches its persistent error/success prompt', {skip:process.platform!=='win32'}, t => {
  const {dir,launcher}=fixture(t)
  const {status,output}=run(launcher)
  assert.equal(status,0,output)
  assert.equal(readdirSync(dir).filter(name=>/^ConnectionReport-.*\.txt$/.test(name)).length,1)
  if(!process.env.MOMO_DIAGNOSTIC_TEST_DIR){
    const file=readdirSync(dir).find(name=>/^ConnectionReport-.*\.txt$/.test(name))
    const report=readFileSync(path.join(dir,file),'utf8').trimStart()
    assert.ok(report.startsWith('MomoCamera connection diagnostic report v6\r\n'))
    assert.ok(report.includes('Sync TCP listener count:')&&report.includes('Local TCP checks:'))
    assert.ok(!/IPv4:|Gateways:|Advertised address:|Sync TCP listeners:|[a-z]:\\/i.test(report),'unexpected address or local path')
  }
  assert.match(output,/Report saved:/,'collector must actually execute through CMD, not just run directly in PowerShell')
  assert.match(output,/Press any key|按任意键/,'launcher must reach its final pause')
  assert.doesNotMatch(output,/is not recognized|不是内部或外部命令/)
})

test('missing helper in a path with spaces and Chinese shows the extraction fix and pauses', {skip:process.platform!=='win32'},t=>{
  const {dir,launcher}=fixture(t)
  rmSync(path.join(dir,'Collect-ConnectionInfo.ps1'))
  const {status,output}=run(launcher)
  assert.equal(status,1)
  assert.match(output,/Extract ALL files/)
  assert.match(output,/Press any key to close this window/)
})

test('PowerShell failure in a path with spaces and Chinese remains visible until the final prompt', {skip:process.platform!=='win32'},t=>{
  const {dir,launcher}=fixture(t)
  writeFileSync(path.join(dir,'Collect-ConnectionInfo.ps1'),"throw 'Controlled collector failure'\r\n",'ascii')
  const {status,output}=run(launcher)
  assert.notEqual(status,0)
  assert.match(output,/ERROR: The collector could not finish/)
  assert.match(output,/Controlled collector failure/)
  assert.match(output,/Press any key to close this window/)
})
