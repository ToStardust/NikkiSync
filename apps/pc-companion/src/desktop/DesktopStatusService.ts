import { AssetRepository, PairingRepository, type DatabaseManager } from '@nikkisync/database'
import type { WeChatGalleryStatus } from '../wechat/WeChatGalleryService.js'

type MiniProgramState = WeChatGalleryStatus['state']
const publicStates: readonly MiniProgramState[] = ['idle','starting','waiting','connected','disconnected','closed','expired','error']

export interface DesktopStatusInput {
  host: string
  port: number
  miniProgramPort?: number
  miniProgramTcpConnections?: number
  miniProgramState?: MiniProgramState
  miniProgramAddressMatch?: boolean | undefined
  assets?: number
}

export interface DesktopStatus {
  service: 'ready'
  lanAvailable?: false
  host: string
  port: number
  miniProgramPort?: number
  miniProgramTcpConnections?: number
  miniProgramState?: MiniProgramState
  miniProgramAddressMatch?: boolean
  assets: number
  pairedDevices: number
  firstRun: boolean
}

/** Shapes local-only desktop UI state without exposing phone credentials or metadata. */
export class DesktopStatusService {
  private readonly assets: AssetRepository
  private readonly pairing: PairingRepository

  constructor(database: DatabaseManager) {
    this.assets=new AssetRepository(database)
    this.pairing = new PairingRepository(database)
  }

  getStatus(input: DesktopStatusInput): DesktopStatus {
    const pairedDevices = this.pairing.countActiveDevices()
    return {
      service: 'ready',
      host: input.host,
      ...(!input.host ? { lanAvailable: false as const } : {}),
      port: input.port,
      ...(input.miniProgramPort === undefined ? {} : { miniProgramPort: input.miniProgramPort }),
      ...(input.miniProgramTcpConnections === undefined ? {} : { miniProgramTcpConnections: input.miniProgramTcpConnections }),
      ...(input.miniProgramPort !== undefined && input.miniProgramState && publicStates.includes(input.miniProgramState)
        ? { miniProgramState: input.miniProgramState } : {}),
      ...(input.host && input.miniProgramPort !== undefined && typeof input.miniProgramAddressMatch==='boolean'
        ? { miniProgramAddressMatch: input.miniProgramAddressMatch } : {}),
      assets: input.assets ?? this.assets.countVisible(),
      pairedDevices,
      firstRun: pairedDevices === 0
    }
  }
}
