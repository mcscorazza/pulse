import { createHash } from "crypto"
import { Block, DataMessage, FinishMessage, parseMessage } from "./validate"

/**
 * Gravação das mensagens v2 (docs/CONTRATO_V2.md, seção 9).
 *
 * O corpo bruto vai para o S3 e o DynamoDB guarda só metadados (tabelas imov_trips e
 * imov_trip_batches). Ordem de um lote: reservar a viagem para o equipamento → S3 → metadado
 * (condicional) → ponteiro da viagem. Só então responde 200. Se algo falhar no meio, o
 * equipamento reenvia e cada passo é seguro de repetir.
 */

export type IngestResult = { status: number; body: Record<string, unknown> }
export type IngestFn = (deviceId: string, message: unknown, rawBody: Buffer) => Promise<IngestResult>

export type Position = [number, number]

export type BatchItem = {
  trip_id: string
  /** seq do primeiro bloco do lote: junto com trip_id, a chave de idempotência. */
  seq: number
  seq_last: number
  seqs: number[]
  n_blocks: number
  device_id: string
  /** SHA-256 de config e blocks. ("hash" é palavra reservada do DynamoDB.) */
  content_hash: string
  s3_key: string
  bytes: number
  fw: string
  ts_first?: number
  received_at: number
  /** Epoch em segundos; atributo de TTL da tabela. */
  expires_at: number
}

export type Pointer = {
  last_seq: number
  received_at: number
  fw: string
  direction: string
  current_pos?: Position
  current_ts?: number
  current_fix?: boolean
}

export type FinishOutcome = "ok" | "conflict" | "foreign"

/** O que o ingest precisa do armazenamento. A implementação real está em aws.ts. */
export interface Store {
  /** Marca a viagem como do equipamento. false se já pertence a outro. */
  claimTrip(tripId: string, deviceId: string, now: number): Promise<boolean>
  putRaw(key: string, body: Buffer): Promise<void>
  /** "exists" se já havia um metadado com a mesma chave. */
  putBatch(item: BatchItem): Promise<"created" | "exists">
  getBatch(tripId: string, seq: number): Promise<{ content_hash: string } | null>
  /** Avança o ponteiro da viagem só se last_seq for maior que o gravado. Perder a corrida não é erro. */
  advancePointer(tripId: string, pointer: Pointer): Promise<void>
  /** Define start_pos se ainda não existir. */
  setStartPos(tripId: string, pos: Position): Promise<void>
  finishTrip(tripId: string, deviceId: string, finalSeq: number, lostSeqs: number[], now: number): Promise<FinishOutcome>
}

export type IngestOptions = {
  retentionDays?: number
  rawPrefix?: string
  now?: () => number
  log?: (message: string) => void
}

export const DEFAULT_RETENTION_DAYS = 30
const CLAIM_CACHE_LIMIT = 10000

/** JSON com chaves em ordem, para o hash não depender da ordem em que o equipamento as escreveu. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]"
  const obj = value as Record<string, unknown>
  return (
    "{" +
    Object.keys(obj)
      .sort()
      .map(k => JSON.stringify(k) + ":" + canonicalJson(obj[k]))
      .join(",") +
    "}"
  )
}

/** Hash de config e blocks, sem fw: um reenvio depois de atualizar o firmware continua idêntico. */
export function contentHash(message: DataMessage): string {
  return createHash("sha256").update(canonicalJson({ config: message.config, blocks: message.blocks })).digest("hex")
}

export function rawKey(prefix: string, tripId: string, seq: number, hash: string): string {
  return `${prefix}/trip_id=${tripId.toLowerCase()}/seq_${String(seq).padStart(8, "0")}_${hash.slice(0, 16)}.json`
}

const lastWithPosition = (blocks: Block[]): Block | undefined => [...blocks].reverse().find(b => b.pos !== null)

export function createIngest(store: Store, options: IngestOptions = {}): IngestFn {
  const retentionSeconds = (options.retentionDays ?? DEFAULT_RETENTION_DAYS) * 86400
  const prefix = (options.rawPrefix ?? "v2/raw").replace(/\/+$/, "")
  const now = options.now ?? (() => Math.floor(Date.now() / 1000))
  const log = options.log ?? (() => {})

  // A posse de uma viagem não muda: depois da primeira confirmação, não precisa ser regravada.
  const claimed = new Set<string>()

  const reply = (status: number, body: Record<string, unknown>): IngestResult => ({ status, body })
  const error = (status: number, message: string): IngestResult => reply(status, { success: false, error: message })

  async function claim(tripId: string, deviceId: string): Promise<boolean> {
    const id = `${tripId.toLowerCase()}|${deviceId}`
    if (claimed.has(id)) return true
    if (!(await store.claimTrip(tripId.toLowerCase(), deviceId, now()))) return false
    if (claimed.size >= CLAIM_CACHE_LIMIT) claimed.clear()
    claimed.add(id)
    return true
  }

  async function ingestData(deviceId: string, m: DataMessage, raw: Buffer): Promise<IngestResult> {
    const tripId = m.trip_id.toLowerCase()
    if (!(await claim(tripId, deviceId))) return error(409, "trip_id belongs to another device")

    const hash = contentHash(m)
    const first = m.blocks[0]
    const last = m.blocks[m.blocks.length - 1]
    const key = rawKey(prefix, tripId, first.seq, hash)

    await store.putRaw(key, raw)

    const received = now()
    const item: BatchItem = {
      trip_id: tripId,
      seq: first.seq,
      seq_last: last.seq,
      seqs: m.blocks.map(b => b.seq),
      n_blocks: m.blocks.length,
      device_id: deviceId,
      content_hash: hash,
      s3_key: key,
      bytes: raw.length,
      fw: m.fw,
      received_at: received,
      expires_at: received + retentionSeconds,
    }
    if (first.ts !== null) item.ts_first = first.ts

    let duplicate = false
    if ((await store.putBatch(item)) === "exists") {
      const existing = await store.getBatch(tripId, first.seq)
      if (existing !== null && existing.content_hash !== hash) {
        // O objeto gravado acima tem outro nome (o hash faz parte dele) e fica sem uso até a expiração.
        log(`conflict: trip ${tripId} seq ${first.seq} already stored with different content`)
        return error(409, "same trip_id and seq with different content")
      }
      if (existing === null) {
        // O metadado expirou entre as duas chamadas: grava de novo.
        await store.putBatch(item)
      } else {
        duplicate = true
      }
    }

    // Também no reenvio idêntico: se a falha foi depois do metadado, o ponteiro ainda não avançou.
    const pointer: Pointer = { last_seq: last.seq, received_at: received, fw: m.fw, direction: m.direction }
    const current = lastWithPosition(m.blocks)
    if (current !== undefined) {
      pointer.current_pos = current.pos as Position
      pointer.current_fix = current.fix
      if (current.ts !== null) pointer.current_ts = current.ts
    }
    await store.advancePointer(tripId, pointer)

    // O início da viagem é a primeira posição do lote que traz o seq 1, mesmo que ele chegue fora de ordem.
    const firstWithPosition = m.blocks.find(b => b.pos !== null)
    if (first.seq === 1 && firstWithPosition !== undefined) {
      await store.setStartPos(tripId, firstWithPosition.pos as Position)
    }

    return reply(200, { success: true, trip_id: tripId, seq: first.seq, duplicate })
  }

  async function ingestFinish(deviceId: string, m: FinishMessage): Promise<IngestResult> {
    const tripId = m.trip_id.toLowerCase()
    if (!(await claim(tripId, deviceId))) return error(409, "trip_id belongs to another device")

    switch (await store.finishTrip(tripId, deviceId, m.final_seq, m.lost_seqs, now())) {
      case "ok":
        return reply(200, { success: true, trip_id: tripId, final_seq: m.final_seq })
      case "foreign":
        return error(409, "trip_id belongs to another device")
      default:
        return error(409, "trip already finished with different final_seq or lost_seqs")
    }
  }

  return async (deviceId, message, rawBody) => {
    const parsed = parseMessage(message)
    if (!parsed.ok) return error(400, parsed.error)
    if (parsed.message.device_id !== deviceId) return error(400, "device_id does not match the signature")

    try {
      return parsed.message.type === "data"
        ? await ingestData(deviceId, parsed.message, rawBody)
        : await ingestFinish(deviceId, parsed.message)
    } catch (e: any) {
      // Sem o corpo no log: ele tem dados do equipamento. 5xx faz o equipamento repetir.
      log(`storage failure (${parsed.message.type}, trip ${parsed.message.trip_id}): ${e?.name ?? "Error"}: ${e?.message ?? e}`)
      return error(500, "Error saving message")
    }
  }
}
