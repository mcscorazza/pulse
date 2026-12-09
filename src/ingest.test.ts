import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { FakeStore } from "./fakeStore"
import { canonicalJson, contentHash, createIngest, rawKey } from "./ingest"
import { DEVICE, TRIP, b64, makeData, makeFinish } from "./testData"

const NOW = 1_800_000_000

function setup(options: { retentionDays?: number; store?: FakeStore } = {}) {
  const store = options.store ?? new FakeStore()
  const logs: string[] = []
  const ingest = createIngest(store, { now: () => NOW, log: m => logs.push(m), retentionDays: options.retentionDays })
  const send = (message: Record<string, any>, device = DEVICE) => ingest(device, message, Buffer.from(JSON.stringify(message)))
  return { store, logs, ingest, send }
}

describe("ingest: lote novo", () => {
  test("grava o corpo bruto no S3, o metadado e o ponteiro da viagem", async () => {
    const { store, send } = setup()
    const msg = makeData({ firstSeq: 1 })
    const res = await send(msg)

    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { success: true, trip_id: TRIP, seq: 1, duplicate: false })

    // S3: o corpo exatamente como chegou, em chave determinística com o hash.
    assert.equal(store.objects.size, 1)
    const [key, body] = [...store.objects.entries()][0]
    assert.ok(key.startsWith(`v2/raw/trip_id=${TRIP}/seq_00000001_`), key)
    assert.match(key, /_[0-9a-f]{16}\.json$/)
    assert.deepEqual(body, Buffer.from(JSON.stringify(msg)))

    const item = store.batches.get(`${TRIP}#1`)!
    assert.equal(item.seq, 1)
    assert.equal(item.seq_last, 10)
    assert.deepEqual(item.seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    assert.equal(item.n_blocks, 10)
    assert.equal(item.device_id, DEVICE)
    assert.equal(item.s3_key, key)
    assert.equal(item.bytes, body.length)
    assert.match(item.content_hash, /^[0-9a-f]{64}$/)
    assert.equal(item.ts_first, 1760000001)
    assert.equal(item.received_at, NOW)
    assert.equal(item.expires_at, NOW + 30 * 86400)

    const trip = store.trips.get(TRIP)!
    assert.equal(trip.device_id, DEVICE)
    assert.equal(trip.status, "OPEN")
    assert.equal(trip.created_at, NOW)
    assert.equal(trip.last_seq, 10)
    assert.deepEqual(trip.current_pos, msg.blocks[9].pos)
    assert.equal(trip.current_ts, 1760000010)
    assert.equal(trip.current_fix, true)
    assert.deepEqual(trip.start_pos, msg.blocks[0].pos)
    assert.equal(trip.fw, "2.0.0")
  })

  test("retenção configurável vira expires_at", async () => {
    const { store, send } = setup({ retentionDays: 7 })
    await send(makeData())
    assert.equal(store.batches.get(`${TRIP}#1`)!.expires_at, NOW + 7 * 86400)
  })

  test("trip_id em maiúsculas é guardado em minúsculas", async () => {
    const { store, send } = setup()
    const upper = TRIP.replace(/[a-f]/g, c => c.toUpperCase()).replace("4000", "4AAA")
    const res = await send(makeData({ trip: upper }))
    assert.equal(res.status, 200)
    assert.ok([...store.batches.keys()][0].startsWith(upper.toLowerCase()))
    assert.ok([...store.objects.keys()][0].includes(`trip_id=${upper.toLowerCase()}/`))
  })

  test("sem posição: ponteiro avança, mas não inventa posição nem início", async () => {
    const { store, send } = setup()
    await send(makeData({ withPos: false }))
    const trip = store.trips.get(TRIP)!
    assert.equal(trip.last_seq, 10)
    assert.equal(trip.current_pos, undefined)
    assert.equal(trip.start_pos, undefined)
  })

  test("a posição atual é a do último bloco que tem posição", async () => {
    const { store, send } = setup()
    const msg = makeData()
    msg.blocks[9].pos = null
    msg.blocks[9].fix = false
    await send(msg)
    assert.deepEqual(store.trips.get(TRIP)!.current_pos, msg.blocks[8].pos)
  })

  test("custo em escritas: a reserva da viagem é feita uma vez, o resto por lote", async () => {
    const { store, send } = setup()
    for (let i = 0; i < 5; i++) await send(makeData({ firstSeq: 1 + i * 10 }))
    assert.equal(store.calls.claimTrip, 1)
    assert.equal(store.calls.putRaw, 5)
    assert.equal(store.calls.putBatch, 5)
    assert.equal(store.calls.advancePointer, 5)
    assert.equal(store.calls.setStartPos, 1) // só o lote que traz o seq 1
    assert.equal(store.calls.getBatch, undefined) // nenhuma leitura sem duplicado
  })
})

describe("ingest: reenvio e idempotência", () => {
  test("reenvio idêntico: 200, duplicate, nada novo guardado", async () => {
    const { store, send } = setup()
    await send(makeData())
    const res = await send(makeData())
    assert.equal(res.status, 200)
    assert.equal((res.body as any).duplicate, true)
    assert.equal(store.batches.size, 1)
    assert.equal(store.objects.size, 1)
  })

  test("reenvio depois de atualizar o firmware (fw diferente) continua idêntico", async () => {
    const { store, send } = setup()
    await send(makeData({ fw: "2.0.0" }))
    const res = await send(makeData({ fw: "2.1.0" }))
    assert.equal(res.status, 200)
    assert.equal((res.body as any).duplicate, true)
    assert.equal(store.objects.size, 1)
  })

  test("a ordem das chaves do JSON não muda o hash", async () => {
    const a = makeData()
    const reordered = { blocks: a.blocks, config: a.config, v: 2, type: "data", trip_id: a.trip_id, device_id: a.device_id, fw: a.fw, direction: a.direction }
    assert.equal(contentHash(a as any), contentHash(reordered as any))
    const { send } = setup()
    await send(a)
    assert.equal((await send(reordered)).status, 200)
  })

  test("mesma chave com conteúdo diferente: 409, o original não muda", async () => {
    const { store, send, logs } = setup()
    await send(makeData())
    const original = store.batches.get(`${TRIP}#1`)!.content_hash

    const altered = makeData()
    altered.blocks[3].data[0] = b64(400, 99)
    const res = await send(altered)

    assert.equal(res.status, 409)
    assert.equal(store.batches.get(`${TRIP}#1`)!.content_hash, original)
    assert.equal(store.batches.size, 1)
    // O objeto do conteúdo divergente tem outro nome: não sobrescreve o original.
    assert.equal(store.objects.size, 2)
    assert.equal(store.trips.get(TRIP)!.last_seq, 10)
    assert.ok(logs.some(l => l.includes("different content")))
  })

  test("a chave do S3 muda com o conteúdo e é estável sem ele", () => {
    const a = makeData()
    const b = makeData()
    b.blocks[0].bat = 0.5
    assert.notEqual(contentHash(a as any), contentHash(b as any))
    assert.equal(rawKey("p", TRIP, 5, "a".repeat(64)), `p/trip_id=${TRIP}/seq_00000005_${"a".repeat(16)}.json`)
  })

  test("canonicalJson ordena chaves em qualquer nível e mantém a ordem das listas", () => {
    assert.equal(canonicalJson({ b: [2, 1], a: { d: null, c: "x" } }), '{"a":{"c":"x","d":null},"b":[2,1]}')
  })
})

describe("ingest: ponteiro da viagem", () => {
  test("lotes fora de ordem: o ponteiro não anda para trás e o início vem do lote do seq 1", async () => {
    const { store, send } = setup()
    const late = makeData({ firstSeq: 11 })
    const early = makeData({ firstSeq: 1 })

    await send(late)
    assert.equal(store.trips.get(TRIP)!.start_pos, undefined)
    await send(early)

    const trip = store.trips.get(TRIP)!
    assert.equal(trip.last_seq, 20)
    assert.deepEqual(trip.current_pos, late.blocks[9].pos)
    assert.deepEqual(trip.start_pos, early.blocks[0].pos)
  })

  test("o início da viagem não é regravado", async () => {
    const { store, send } = setup()
    const first = makeData({ firstSeq: 1 })
    await send(first)
    const other = makeData({ firstSeq: 1 })
    other.blocks[0].pos = [1, 1]
    await send(other) // 409, mas mesmo assim não pode mexer no início
    assert.deepEqual(store.trips.get(TRIP)!.start_pos, first.blocks[0].pos)
  })
})

describe("ingest: viagem de outro equipamento", () => {
  test("409 e nada é gravado", async () => {
    const { store, send } = setup()
    await send(makeData())
    const objectsBefore = store.objects.size

    const res = await send(makeData({ device: "OUTRO-DL" }), "OUTRO-DL")

    assert.equal(res.status, 409)
    assert.equal(store.objects.size, objectsBefore)
    assert.equal(store.batches.size, 1)
    assert.equal(store.trips.get(TRIP)!.device_id, DEVICE)
  })

  test("o finish de outro equipamento também é recusado", async () => {
    const { store, send } = setup()
    await send(makeData())
    const res = await send(makeFinish({ device: "OUTRO-DL" }), "OUTRO-DL")
    assert.equal(res.status, 409)
    assert.equal(store.trips.get(TRIP)!.final_seq, undefined)
  })
})

describe("ingest: validação e autenticação", () => {
  test("mensagem inválida: 400, sem tocar no armazenamento", async () => {
    const { store, send } = setup()
    const msg = makeData()
    msg.blocks[0].bat = 7
    const res = await send(msg)
    assert.equal(res.status, 400)
    assert.match((res.body as any).error, /bat/)
    assert.deepEqual(store.calls, {})
  })

  test("device_id da mensagem diferente do autenticado: 400", async () => {
    const { store, ingest } = setup()
    const msg = makeData({ device: "DL-A" })
    const res = await ingest("DL-B", msg, Buffer.from(JSON.stringify(msg)))
    assert.equal(res.status, 400)
    assert.deepEqual(store.calls, {})
  })
})

describe("ingest: falhas do armazenamento (o equipamento repete)", () => {
  const boom = (name: string) => Object.assign(new Error("simulated " + name), { name })

  test("falha no S3: 500 e nenhum metadado", async () => {
    const { store, send } = setup()
    store.failNext.set("putRaw", boom("S3Error"))
    const res = await send(makeData())
    assert.equal(res.status, 500)
    assert.equal(store.batches.size, 0)
    assert.equal((await send(makeData())).status, 200) // o reenvio funciona
    assert.equal(store.batches.size, 1)
  })

  test("falha ao gravar o metadado: 500, e o reenvio completa sem duplicar o objeto", async () => {
    const { store, send } = setup()
    store.failNext.set("putBatch", boom("ProvisionedThroughputExceededException"))
    assert.equal((await send(makeData())).status, 500)
    assert.equal(store.batches.size, 0)
    assert.equal(store.objects.size, 1) // já estava no S3

    const res = await send(makeData())
    assert.equal(res.status, 200)
    assert.equal((res.body as any).duplicate, false)
    assert.equal(store.objects.size, 1) // mesma chave: sobrescreveu
    assert.equal(store.batches.size, 1)
    assert.equal(store.trips.get(TRIP)!.last_seq, 10)
  })

  test("falha no ponteiro depois do metadado: o reenvio idêntico ainda avança o ponteiro", async () => {
    const { store, send } = setup()
    store.failNext.set("advancePointer", boom("InternalServerError"))
    assert.equal((await send(makeData())).status, 500)
    assert.equal(store.batches.size, 1)
    assert.equal(store.trips.get(TRIP)!.last_seq, undefined)

    const res = await send(makeData())
    assert.equal(res.status, 200)
    assert.equal((res.body as any).duplicate, true)
    assert.equal(store.trips.get(TRIP)!.last_seq, 10)
  })

  test("falha ao reservar a viagem: 500 e nada gravado", async () => {
    const { store, send } = setup()
    store.failNext.set("claimTrip", boom("InternalServerError"))
    assert.equal((await send(makeData())).status, 500)
    assert.equal(store.objects.size, 0)
    assert.equal(store.batches.size, 0)
  })

  test("o log da falha não leva o corpo da mensagem", async () => {
    const { store, send, logs } = setup()
    store.failNext.set("putRaw", boom("S3Error"))
    const msg = makeData()
    await send(msg)
    assert.equal(logs.length, 1)
    assert.ok(!logs[0].includes(msg.blocks[0].data[0]))
    assert.ok(logs[0].includes("S3Error"))
  })

  test("metadado que expira entre o 'já existe' e a leitura é gravado de novo", async () => {
    class Racy extends FakeStore {
      async getBatch(tripId: string, seq: number) {
        this.calls.getBatch = (this.calls.getBatch ?? 0) + 1
        this.batches.delete(`${tripId}#${seq}`) // o TTL apagou agora
        return null
      }
    }
    const store = new Racy()
    const { send } = setup({ store })
    await send(makeData())
    const res = await send(makeData())
    assert.equal(res.status, 200)
    assert.equal(store.batches.size, 1)
  })
})

describe("ingest: finish", () => {
  test("registra o fim da viagem", async () => {
    const { store, send } = setup()
    await send(makeData())
    const res = await send(makeFinish({ finalSeq: 10, lost: [] }))
    assert.equal(res.status, 200)
    const trip = store.trips.get(TRIP)!
    assert.equal(trip.status, "FINISHED")
    assert.equal(trip.final_seq, 10)
    assert.deepEqual(trip.lost_seqs, [])
    assert.equal(trip.finished_at, NOW)
  })

  test("finish idêntico repetido: 200; diferente: 409 e o primeiro vale", async () => {
    const { store, send } = setup()
    await send(makeFinish({ finalSeq: 20, lost: [3, 4] }))
    assert.equal((await send(makeFinish({ finalSeq: 20, lost: [3, 4] }))).status, 200)
    assert.equal((await send(makeFinish({ finalSeq: 21, lost: [3, 4] }))).status, 409)
    assert.equal((await send(makeFinish({ finalSeq: 20, lost: [3] }))).status, 409)
    const trip = store.trips.get(TRIP)!
    assert.equal(trip.final_seq, 20)
    assert.deepEqual(trip.lost_seqs, [3, 4])
  })

  test("finish que chega antes de qualquer lote cria a viagem; os lotes depois ainda entram", async () => {
    const { store, send } = setup()
    assert.equal((await send(makeFinish({ finalSeq: 10 }))).status, 200)
    assert.equal(store.trips.get(TRIP)!.status, "FINISHED")
    assert.equal((await send(makeData())).status, 200)
    assert.equal(store.trips.get(TRIP)!.status, "FINISHED") // o lote não reabre a viagem
    assert.equal(store.trips.get(TRIP)!.last_seq, 10)
  })

  test("viagem já processada: o mesmo finish continua 200 e o status não volta atrás", async () => {
    const { store, send } = setup()
    await send(makeFinish({ finalSeq: 10 }))
    store.trips.get(TRIP)!.status = "PROCESSED" // o tripMerger terminou
    assert.equal((await send(makeFinish({ finalSeq: 10 }))).status, 200)
    assert.equal(store.trips.get(TRIP)!.status, "PROCESSED")
    assert.equal((await send(makeFinish({ finalSeq: 11 }))).status, 409)
  })
})
