import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import net from 'node:net'
import test from 'node:test'
import { clientApi } from '../wechat-crypto-spike/client-api.mjs'
import { SharedLanListener } from '../../apps/pc-companion/dist/src/server/SharedLanListener.js'

async function echo(marker) {
  const server = net.createServer(socket => {
    socket.on('error', () => {})
    socket.write(Buffer.from([marker]))
    socket.pipe(socket)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { port: server.address().port, stop: () => new Promise(resolve => server.close(resolve)) }
}

async function send(port, chunks) {
  const socket = net.createConnection({ port, host: '127.0.0.1' })
  socket.setTimeout(2500, () => socket.destroy(new Error('relay fixture timed out')))
  const connected = once(socket, 'connect')
  const finished = once(socket, 'close')
  const reply = []
  socket.on('data', bytes => {
    reply.push(bytes)
    if (reply.reduce((length, data) => length + data.length, 0) >= 1 + chunks.reduce((length, data) => length + data.length, 0))
      socket.destroy()
  })
  try {
    await connected
    for (const chunk of chunks) {
      socket.write(chunk)
      await new Promise(resolve => setTimeout(resolve, 12))
    }
    await finished
    return Buffer.concat(reply)
  } finally { socket.destroy() }
}

test('one LAN port routes fragmented TLS and the shipped WeChat first frame with no byte changes', async () => {
  const phone = await echo(0xa1)
  const mini = await echo(0xb2)
  const relay = new SharedLanListener()
  try {
    const port = await relay.start('127.0.0.1', 0)
    relay.attachApp(phone.port)
    const tls = Buffer.from([0x16, 3, 1, 2, 3, 4, 5])
    const { createLivePeer } = clientApi('noise-vendor')
    const peer = createLivePeer(true, randomBytes(32), 'isolated LAN relay fixture', randomBytes(64))
    const framed = clientApi().frame(peer.sendHandshake())
    peer.close()
    assert.deepEqual([...framed.subarray(0, 2)], [0, 48])
    const chunks = bytes => [bytes.subarray(0, 1), bytes.subarray(1, 3), bytes.subarray(3)]

    assert.deepEqual(await send(port, chunks(tls)), Buffer.concat([Buffer.from([0xa1]), tls]))
    assert.equal((await send(port, [framed])).length, 0, 'Raw WeChat stays closed until a QR session is ready')
    const detach = relay.attachMiniProgram(mini.port, ['127.0.0.1'])
    const both = await Promise.all([send(port, chunks(tls)), send(port, chunks(framed))])
    assert.deepEqual(both, [Buffer.concat([Buffer.from([0xa1]), tls]), Buffer.concat([Buffer.from([0xb2]), framed])])
    assert.equal((await send(port, [Buffer.from('GET /')])).length, 0)
    detach()
    const detachOtherAddress = relay.attachMiniProgram(mini.port, ['192.168.123.99'])
    assert.equal((await send(port, [framed])).length, 0, 'Only addresses advertised in the QR can reach WeChat')
    detachOtherAddress()
    assert.deepEqual(await send(port, [tls]), Buffer.concat([Buffer.from([0xa1]), tls]))
  } finally {
    await relay.stop()
    await Promise.all([phone.stop(), mini.stop()])
  }
})
