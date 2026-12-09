/**
 * Validação do conteúdo das mensagens v2 (docs/CONTRATO_V2.md, seções 2 e 3).
 *
 * Só roda DEPOIS de a assinatura conferir (auth.ts): a mensagem já é autêntica, mas pode estar
 * errada (firmware com defeito). Qualquer falha vira 400 com o motivo no campo `error`.
 */

export const MAX_BLOCKS = 10
export const MAX_CHANNELS = 32
/** Bytes de um canal em um bloco de 1 s. 8 KB = 4.096 amostras, bem acima das 200/250 de hoje. */
export const MAX_CHANNEL_BYTES = 8192
export const MAX_LOST_SEQS = 10000

export type Channel = { id: string; unit: "ue" | "kg" | "g" | "mv"; a: number; b: number }

export type Block = {
  seq: number
  ts: number | null
  pos: [number, number] | null
  fix: boolean
  bat: number
  data: string[]
}

export type DataMessage = {
  type: "data"
  device_id: string
  trip_id: string
  fw: string
  direction: "A_TO_B" | "B_TO_A"
  config: { enc: "u16le"; sg_hz?: number; acc_hz?: number; channels: Channel[] }
  blocks: Block[]
}

export type FinishMessage = {
  type: "finish"
  device_id: string
  trip_id: string
  final_seq: number
  lost_seqs: number[]
}

export type ParseResult = { ok: true; message: DataMessage | FinishMessage } | { ok: false; error: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEVICE_ID = /^[A-Za-z0-9._-]{1,64}$/
const CHANNEL_ID = /^[A-Za-z0-9._-]{1,16}$/
const FIRMWARE = /^[\x20-\x7e]{1,32}$/
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const UNITS = new Set(["ue", "kg", "g", "mv"])

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isUint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const isPositiveInt = (v: unknown): v is number => isUint(v) && v >= 1
const isFinite_ = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)

/** Bytes que o base64 decodifica, sem decodificar. A regex já garante o formato. */
export function base64DecodedLength(text: string): number {
  if (text.length === 0) return 0
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0
  return (text.length / 4) * 3 - padding
}

export function parseMessage(input: unknown): ParseResult {
  if (!isObject(input)) return fail("body must be a JSON object")
  if (input.v !== 2) return fail("v must be 2")
  if (typeof input.device_id !== "string" || !DEVICE_ID.test(input.device_id)) return fail("device_id is invalid")
  if (typeof input.trip_id !== "string" || !UUID.test(input.trip_id)) return fail("trip_id must be a UUID")

  if (input.type === "data") return parseData(input)
  if (input.type === "finish") return parseFinish(input)
  return fail('type must be "data" or "finish"')
}

function fail(error: string): ParseResult {
  return { ok: false, error }
}

function parseFinish(m: Record<string, unknown>): ParseResult {
  if (!isPositiveInt(m.final_seq)) return fail("final_seq must be an integer >= 1")
  if (!Array.isArray(m.lost_seqs)) return fail("lost_seqs must be a list")
  if (m.lost_seqs.length > MAX_LOST_SEQS) return fail(`lost_seqs has more than ${MAX_LOST_SEQS} items`)

  let previous = 0
  for (const s of m.lost_seqs) {
    if (!isPositiveInt(s) || s > m.final_seq) return fail("lost_seqs must hold integers from 1 to final_seq")
    if (s <= previous) return fail("lost_seqs must be in increasing order, without repeats")
    previous = s
  }

  return {
    ok: true,
    message: {
      type: "finish",
      device_id: m.device_id as string,
      trip_id: m.trip_id as string,
      final_seq: m.final_seq,
      lost_seqs: m.lost_seqs as number[],
    },
  }
}

function parseData(m: Record<string, unknown>): ParseResult {
  if (typeof m.fw !== "string" || !FIRMWARE.test(m.fw)) return fail("fw must be 1 to 32 printable characters")
  if (m.direction !== "A_TO_B" && m.direction !== "B_TO_A") return fail('direction must be "A_TO_B" or "B_TO_A"')

  const config = m.config
  if (!isObject(config)) return fail("config must be an object")
  if (config.enc !== "u16le") return fail('config.enc must be "u16le"')
  for (const key of ["sg_hz", "acc_hz"] as const) {
    if (config[key] !== undefined && !isPositiveInt(config[key])) return fail(`config.${key} must be an integer >= 1`)
  }

  const channels = config.channels
  if (!Array.isArray(channels) || channels.length < 1 || channels.length > MAX_CHANNELS) {
    return fail(`config.channels must hold 1 to ${MAX_CHANNELS} channels`)
  }
  const seen = new Set<string>()
  for (let i = 0; i < channels.length; i++) {
    const c = channels[i]
    if (!isObject(c)) return fail(`config.channels[${i}] must be an object`)
    if (typeof c.id !== "string" || !CHANNEL_ID.test(c.id)) return fail(`config.channels[${i}].id is invalid`)
    if (seen.has(c.id)) return fail(`config.channels[${i}].id is repeated`)
    seen.add(c.id)
    if (typeof c.unit !== "string" || !UNITS.has(c.unit)) return fail(`config.channels[${i}].unit is invalid`)
    if (!isFinite_(c.a) || !isFinite_(c.b)) return fail(`config.channels[${i}].a and b must be numbers`)
  }

  const blocks = m.blocks
  if (!Array.isArray(blocks) || blocks.length < 1 || blocks.length > MAX_BLOCKS) {
    return fail(`blocks must hold 1 to ${MAX_BLOCKS} blocks`)
  }
  let previousSeq = 0
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (!isObject(b)) return fail(`blocks[${i}] must be an object`)
    if (!isPositiveInt(b.seq)) return fail(`blocks[${i}].seq must be an integer >= 1`)
    if (b.seq <= previousSeq) return fail(`blocks[${i}].seq must be greater than the previous one`)
    previousSeq = b.seq
    if (b.ts !== null && !isUint(b.ts)) return fail(`blocks[${i}].ts must be an integer or null`)
    if (b.pos !== null) {
      const p = b.pos
      if (!Array.isArray(p) || p.length !== 2 || !isFinite_(p[0]) || !isFinite_(p[1])) {
        return fail(`blocks[${i}].pos must be [lat, lng] or null`)
      }
      if (Math.abs(p[0]) > 90 || Math.abs(p[1]) > 180) return fail(`blocks[${i}].pos is out of range`)
    }
    if (typeof b.fix !== "boolean") return fail(`blocks[${i}].fix must be a boolean`)
    if (!isFinite_(b.bat) || b.bat < 0 || b.bat > 1) return fail(`blocks[${i}].bat must be between 0 and 1`)
    if (!Array.isArray(b.data) || b.data.length !== channels.length) {
      return fail(`blocks[${i}].data must have one item per channel`)
    }
    for (let j = 0; j < b.data.length; j++) {
      const d = b.data[j]
      if (typeof d !== "string" || !BASE64.test(d)) return fail(`blocks[${i}].data[${j}] is not valid base64`)
      const bytes = base64DecodedLength(d)
      if (bytes % 2 !== 0) return fail(`blocks[${i}].data[${j}] must hold whole 16-bit samples`)
      if (bytes > MAX_CHANNEL_BYTES) return fail(`blocks[${i}].data[${j}] is larger than ${MAX_CHANNEL_BYTES} bytes`)
    }
  }

  return { ok: true, message: m as unknown as DataMessage }
}
