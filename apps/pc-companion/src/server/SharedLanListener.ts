import net, { type AddressInfo, type Server, type Socket } from 'node:net'

const FIRST_BYTES_DEADLINE_MS = 5_000
const MAX_PENDING_CONNECTIONS = 96
// The existing WeChat Noise handshake starts with a big-endian length of
// 48 bytes (32-byte ephemeral key and 16-byte authentication tag).
const WECHAT_FIRST_MESSAGE_BYTES = 48

/** Dispatches encrypted byte streams to the two existing loopback listeners. */
export class SharedLanListener {
  private server: Server | undefined
  private appPort: number | undefined
  private miniProgram: { port: number; addresses: ReadonlySet<string> } | undefined
  private readonly clients = new Set<Socket>()
  private pending = 0
  private routedToMiniProgram = 0

  get miniProgramTcpConnections(): number { return this.routedToMiniProgram }

  async start(host: string, port: number): Promise<number> {
    if (this.server) throw new Error('Shared LAN listener already started')
    const server = net.createServer({ noDelay: true, allowHalfOpen: true }, client => this.route(client))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.server = server
    server.on('error', () => console.error('[NikkiSync] Shared LAN listener reported an error'))
    return (server.address() as AddressInfo).port
  }

  attachApp(port: number): void { this.appPort = port }

  attachMiniProgram(port: number, hosts: readonly string[]): () => void {
    if (!this.server) throw new Error('Shared LAN listener unavailable')
    const active = { port, addresses: new Set(hosts) }
    this.miniProgram = active
    this.routedToMiniProgram = 0
    return () => { if (this.miniProgram === active) this.miniProgram = undefined }
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.appPort = undefined
    this.miniProgram = undefined
    for (const client of this.clients) client.destroy()
    if (server) await new Promise<void>(resolve => server.close(() => resolve()))
  }

  private route(client: Socket): void {
    if (this.pending >= MAX_PENDING_CONNECTIONS) { client.destroy(); return }
    this.clients.add(client)
    this.pending++
    let pending = true
    let first: number | undefined
    let upstream: Socket | undefined
    const close = () => { client.destroy(); upstream?.destroy() }
    const deadline = setTimeout(close, FIRST_BYTES_DEADLINE_MS)
    deadline.unref()
    const finishPending = () => {
      if (!pending) return
      pending = false
      this.pending--
      clearTimeout(deadline)
    }
    client.on('error', close)
    client.once('end', () => { if (!upstream) client.end() })
    client.once('close', () => {
      finishPending()
      this.clients.delete(client)
      if (!client.readableEnded || !client.writableFinished) upstream?.destroy()
    })

    const classify = (chunk: Buffer) => {
      if (first === undefined && chunk.length === 1) { first = chunk[0]; return }
      client.pause()
      client.off('data', classify)
      const lead = first ?? chunk[0]
      const next = chunk[first === undefined ? 1 : 0]
      const mini = this.miniProgram
      const address = client.localAddress?.replace(/^::ffff:/, '') ?? ''
      let port: number | undefined
      if (lead === 0x16 && next === 0x03) {
        port = this.appPort
      } else if (lead === 0 && next === WECHAT_FIRST_MESSAGE_BYTES && mini?.addresses.has(address)) {
        port = mini.port
        this.routedToMiniProgram++
      }
      if (!port) { close(); return }

      const peer = net.connect({ host: '127.0.0.1', port, noDelay: true, allowHalfOpen: true })
      upstream = peer
      peer.on('error', close)
      peer.once('close', () => {
        if (!peer.readableEnded || !peer.writableFinished) client.destroy()
      })
      peer.once('connect', () => {
        finishPending()
        if (client.destroyed) { peer.destroy(); return }
        if (first !== undefined) peer.write(Buffer.from([first]))
        peer.write(chunk)
        client.pipe(peer)
        peer.pipe(client)
      })
    }
    client.on('data', classify)
  }
}
