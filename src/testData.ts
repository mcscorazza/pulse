/** Mensagens v2 de exemplo para os testes (valores inventados). */

export const TRIP = "00000000-0000-4000-8000-000000000001"
export const DEVICE = "DL-EXEMPLO"

export type MakeOptions = {
  trip?: string
  device?: string
  firstSeq?: number
  blocks?: number
  /** Bytes por canal em cada bloco (par). */
  bytesPerChannel?: number
  withPos?: boolean
  fw?: string
  seqs?: number[]
}

/** Bytes determinísticos: a mensagem fica igual a cada chamada com as mesmas opções. */
export function b64(bytes: number, salt = 0): string {
  const buf = Buffer.alloc(bytes)
  for (let i = 0; i < bytes; i++) buf[i] = (i * 31 + salt) & 0xff
  return buf.toString("base64")
}

export function makeData(o: MakeOptions = {}): Record<string, any> {
  const first = o.firstSeq ?? 1
  const seqs = o.seqs ?? Array.from({ length: o.blocks ?? 10 }, (_, i) => first + i)
  const bytes = o.bytesPerChannel ?? 400
  return {
    v: 2,
    type: "data",
    device_id: o.device ?? DEVICE,
    trip_id: o.trip ?? TRIP,
    fw: o.fw ?? "2.0.0",
    direction: "A_TO_B",
    config: {
      enc: "u16le",
      sg_hz: 200,
      acc_hz: 250,
      channels: [
        { id: "SG15", unit: "ue", a: -0.149231, b: 372.9 },
        { id: "ACC1.x", unit: "g", a: 0.00098, b: -1.61 },
      ],
    },
    blocks: seqs.map(seq => ({
      seq,
      ts: 1760000000 + seq,
      pos: o.withPos === false ? null : [-10 + seq / 1e6, -50 - seq / 1e6],
      fix: true,
      bat: 0.87,
      data: [b64(bytes, seq), b64(bytes, seq + 1)],
    })),
  }
}

export function makeFinish(o: { trip?: string; device?: string; finalSeq?: number; lost?: number[] } = {}): Record<string, any> {
  return {
    v: 2,
    type: "finish",
    device_id: o.device ?? DEVICE,
    trip_id: o.trip ?? TRIP,
    final_seq: o.finalSeq ?? 20,
    lost_seqs: o.lost ?? [],
  }
}
