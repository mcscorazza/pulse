import { BatchItem, FinishOutcome, Pointer, Position, Store } from "./ingest"

/**
 * Store em memória para testes. Reproduz as condições do DynamoDB (aws.ts): reservar viagem,
 * metadado condicional, ponteiro que não anda para trás, fim de viagem idempotente.
 * Só é usado por testes.
 */

export type FakeTrip = {
  device_id: string
  created_at: number
  status: "OPEN" | "FINISHED" | "PROCESSED"
  last_seq?: number
  last_received_at?: number
  fw?: string
  direction?: string
  current_pos?: Position
  current_ts?: number
  current_fix?: boolean
  start_pos?: Position
  final_seq?: number
  lost_seqs?: number[]
  finished_at?: number
}

export class FakeStore implements Store {
  objects = new Map<string, Buffer>()
  batches = new Map<string, BatchItem>()
  trips = new Map<string, FakeTrip>()
  /** Quantas chamadas de cada método foram feitas (para conferir o custo em escritas). */
  calls: Record<string, number> = {}
  /** Falha a próxima chamada do método com este erro (uma vez). */
  failNext = new Map<string, Error>()

  private enter(method: string): void {
    this.calls[method] = (this.calls[method] ?? 0) + 1
    const err = this.failNext.get(method)
    if (err) {
      this.failNext.delete(method)
      throw err
    }
  }

  async claimTrip(tripId: string, deviceId: string, now: number): Promise<boolean> {
    this.enter("claimTrip")
    const trip = this.trips.get(tripId)
    if (trip && trip.device_id !== deviceId) return false
    if (!trip) this.trips.set(tripId, { device_id: deviceId, created_at: now, status: "OPEN" })
    return true
  }

  async putRaw(key: string, body: Buffer): Promise<void> {
    this.enter("putRaw")
    this.objects.set(key, Buffer.from(body))
  }

  async putBatch(item: BatchItem): Promise<"created" | "exists"> {
    this.enter("putBatch")
    const k = `${item.trip_id}#${item.seq}`
    if (this.batches.has(k)) return "exists"
    this.batches.set(k, { ...item })
    return "created"
  }

  async getBatch(tripId: string, seq: number): Promise<{ content_hash: string } | null> {
    this.enter("getBatch")
    const item = this.batches.get(`${tripId}#${seq}`)
    return item ? { content_hash: item.content_hash } : null
  }

  async advancePointer(tripId: string, p: Pointer): Promise<void> {
    this.enter("advancePointer")
    const trip = this.trips.get(tripId)
    if (!trip) throw new Error("trip not claimed") // no DynamoDB o UpdateCommand criaria o item; o ingest sempre reserva antes
    if (trip.last_seq !== undefined && !(trip.last_seq < p.last_seq)) return
    trip.last_seq = p.last_seq
    trip.last_received_at = p.received_at
    trip.fw = p.fw
    trip.direction = p.direction
    if (p.current_pos !== undefined) {
      trip.current_pos = p.current_pos
      trip.current_fix = p.current_fix
      if (p.current_ts !== undefined) trip.current_ts = p.current_ts
    }
  }

  async setStartPos(tripId: string, pos: Position): Promise<void> {
    this.enter("setStartPos")
    const trip = this.trips.get(tripId)
    if (!trip) throw new Error("trip not claimed")
    if (trip.start_pos === undefined) trip.start_pos = pos
  }

  async finishTrip(tripId: string, deviceId: string, finalSeq: number, lostSeqs: number[], now: number): Promise<FinishOutcome> {
    this.enter("finishTrip")
    const trip = this.trips.get(tripId)
    if (trip && trip.device_id !== deviceId) return "foreign"
    const same = trip?.final_seq === finalSeq && JSON.stringify(trip?.lost_seqs) === JSON.stringify(lostSeqs)
    if (trip && trip.final_seq !== undefined && !same) return "conflict"
    if (trip && trip.status === "PROCESSED") return same ? "ok" : "conflict"
    if (!trip) {
      this.trips.set(tripId, { device_id: deviceId, created_at: now, status: "OPEN" })
    }
    const t = this.trips.get(tripId) as FakeTrip
    t.final_seq = finalSeq
    t.lost_seqs = [...lostSeqs]
    t.finished_at ??= now
    t.status = "FINISHED"
    return "ok"
  }
}
