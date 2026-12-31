import { randomBytes } from 'node:crypto'
import net from 'node:net'
import { spawn } from 'node:child_process'
import type { SharedLanListener } from '../server/SharedLanListener.js'
import { createGalleryServer, releaseProtocolRuntime, type GalleryConfig, type GalleryEvents, type GallerySource } from './GalleryRuntime.mjs'

type Listener = { port: number; stop(): Promise<void> }
const MINI_PROGRAM_PORT = 28081

export function miniProgramPortForSyncPort(syncPort: number): number {
  // The App's configured port always has priority.
  return syncPort === MINI_PROGRAM_PORT ? 28082 : MINI_PROGRAM_PORT
}

export class MiniProgramPortUnavailable extends Error {
  constructor(readonly port: number) { super('微信小程序连接端口暂不可用') }
}

export interface WeChatGalleryStatus { state: 'idle'|'starting'|'waiting'|'connected'|'disconnected'|'closed'|'expired'|'error'; photoCount: number; originalsSent: number; expiresAt?: string }
export interface WeChatGalleryConfig {
  host: string | (() => string)
  hosts?(): string[]
  port?: number
  snapshot(): Promise<GallerySource>
  qrSvg(payload: string): Promise<string>
  listen?(config: GalleryConfig, source: GallerySource, events: GalleryEvents): Promise<Listener>
  ttlMs?: number
  sharedLan?: SharedLanListener
  reservePort?(): Promise<number>
  onWorkSettled?(): void
}
async function listen(config: GalleryConfig, source: GallerySource, events: GalleryEvents, sharedLan?: SharedLanListener): Promise<Listener> {
  const service = createGalleryServer(config, source, {events,allowLivePackaging:false})
  try {
    const host = sharedLan ? '127.0.0.1' : config.hosts && config.hosts.length > 1 ? '0.0.0.0' : config.host
    await new Promise<void>((resolve,reject)=>{service.server.once('error',reject);service.server.listen(sharedLan ? 0 : config.port,host,resolve)})
    const bound = (service.server.address() as net.AddressInfo).port
    const detach = sharedLan?.attachMiniProgram(bound, config.hosts ?? [config.host])
    if (detach) service.server.once('close', detach)
    // Lifetime errors close the session, never become an unhandled process exception.
    service.server.on('error',()=>{events.disconnected();void service.stop()})
    return {port: sharedLan ? config.port : bound, stop: () => { detach?.(); return service.stop() }}
  } catch (error) {
    await service.stop()
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EADDRINUSE' || code === 'EACCES') throw new MiniProgramPortUnavailable(config.port)
    throw new Error('微信照片连接未能开启')
  }
}
export class WeChatGalleryService {
  private current: WeChatGalleryStatus = {state:'idle',photoCount:0,originalsSent:0}
  private listener: Listener | undefined
  private closing: Promise<void> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private generation = 0
  private advertisedHosts: readonly string[] = []
  private queue: Promise<unknown> = Promise.resolve()
  constructor(private readonly config: WeChatGalleryConfig) {}
  status(): WeChatGalleryStatus { return {...this.current} }
  // Local checks compare against all addresses actually encoded, including alternate adapters.
  matchesCurrentAddress(host:string): boolean | undefined {
    return host && this.advertisedHosts.length ? this.advertisedHosts.includes(host) : undefined
  }
  start(): Promise<WeChatGalleryStatus & {qrSvg:string}> {
    const generation=++this.generation
    const operation=this.queue.catch(()=>{}).then(()=>this.startSession(generation))
    this.queue=operation
    return operation
  }
  private async release(): Promise<void> {
    this.advertisedHosts=[]
    clearTimeout(this.timer);this.timer=undefined
    const old=this.listener;this.listener=undefined
    if (old) this.closing = old.stop()
    const closing = this.closing
    try { await closing }
    finally {
      if (this.closing === closing) this.closing = undefined
      releaseProtocolRuntime()
      this.config.onWorkSettled?.()
    }
  }
  private scheduleExpiry(generation: number, expiresAt: string): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      if (generation !== this.generation) return
      ++this.generation
      this.current.state = 'expired'
      void this.release().catch(() => {})
    }, Math.max(1, Date.parse(expiresAt)-Date.now()))
    this.timer.unref()
  }
  async stop(): Promise<void> {++this.generation;this.current={state:'closed',photoCount:0,originalsSent:0};await this.release()}
  private async startSession(generation:number): Promise<WeChatGalleryStatus & {qrSvg:string}> {
    const active=()=>generation===this.generation
    const guard=()=>{if(!active())throw new Error('连接操作已取消')}
    let listener:Listener|undefined
    await this.release();guard()
    this.current={state:'starting',photoCount:0,originalsSent:0}
    try {
      const host=typeof this.config.host === 'function' ? this.config.host() : this.config.host
      if (!net.isIPv4(host)||! /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) throw new Error('请连接局域网后重试')
      const hosts=[...new Set([host,...(this.config.hosts?.()??[]).filter(value=>net.isIPv4(value)&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(value))])].slice(0,8)
      const source=await this.config.snapshot();guard()
      const port=this.config.port ?? (await this.config.reservePort?.()) ?? MINI_PROGRAM_PORT
      guard()
      const expiresAt=new Date(Date.now()+(this.config.ttlMs??600000)).toISOString()
      const payload:GalleryConfig={type:'NikkiSyncLocalGalleryLive',version:1,resume:1,...(source.deletion?{deletion:1 as const}:{}),host,...(hosts.length>1?{hosts}:{}),port,key:randomBytes(32).toString('hex'),sessionId:randomBytes(16).toString('hex'),expiresAt}
      this.current={state:'waiting',photoCount:source.count,originalsSent:0,expiresAt}
      const events:GalleryEvents={
        authenticated:()=>{if(active())this.current.state='connected'},
        disconnected:()=>{if(active())this.current.state='disconnected';this.config.onWorkSettled?.()},
        transferred:()=>{if(active())this.current.originalsSent++},
        refreshed:count=>{if(active())this.current.photoCount=count},
        settled:()=>this.config.onWorkSettled?.(),
        expiryChanged:nextExpiry=>{
          if(!active())return
          this.current.expiresAt=nextExpiry
          if(this.listener)this.scheduleExpiry(generation,nextExpiry)
        }
      }
      listener=this.config.listen
        ? await this.config.listen(payload,source,events)
        : await listen(payload,source,events,this.config.sharedLan)
      guard()
      const svg=await this.config.qrSvg(JSON.stringify(payload));payload.key='';guard()
      this.advertisedHosts=hosts
      this.listener=listener;listener=undefined
      this.scheduleExpiry(generation,this.current.expiresAt??expiresAt)
      return {...this.status(),qrSvg:svg}
    } catch(error) {
      await listener?.stop()
      if(active())this.current={state:'error',photoCount:0,originalsSent:0}
      throw error
    }
  }
}

// Package-owned conversion script only; source bytes travel through pipes, never a command string/file.
export function resizeForWeChat(bytes:Uint8Array, script:string):Promise<Uint8Array> {
  return new Promise((resolve,reject)=>{
    // Run only our bundled converter in this child process; never change the user's persisted policy.
    const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script],{windowsHide:true,stdio:['pipe','pipe','pipe']})
    const chunks:Buffer[]=[];let size=0,settled=false
    const finish=(failed:boolean)=>{if(settled)return;settled=true;clearTimeout(timer);if(failed){child.kill();reject(new Error('照片预览暂不可用'))}else resolve(Buffer.concat(chunks))}
    const timer=setTimeout(()=>finish(true),15000)
    child.on('error',()=>finish(true));child.stdin.on('error',()=>finish(true));child.stderr.on('data',()=>{})
    child.stdout.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>524288)finish(true);else chunks.push(chunk)})
    child.on('close',code=>finish(code!==0||size<4));child.stdin.end(bytes)
  })
}
