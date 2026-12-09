import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { Server } from "http"
import type { AddressInfo } from "net"
import { computeSignature, deriveDeviceKey } from "./auth"
import { FakeStore } from "./fakeStore"
import { createIngest } from "./ingest"
import { createV2Router } from "./v2"
import { DEVICE, TRIP, makeData, makeFinish } from "./testData"

/** Fluxo completo: assinatura real, corpo bruto, validação e gravação (com armazenamento em memória). */

const MASTER = Buffer.from("chave-mestra-de-exemplo")

describe("POST /v2/ingest com gravação", () => {
  let server: Server
  let base: string
  const store = new FakeStore()

  before(async () => {
    const app = express()
    const ingest = createIngest(store, { log: () => {} })
    app.use("/v2", createV2Router({ masterKey: MASTER, blocked: new Set(["DL-BLOQUEADO"]), ingest }))
    app.use(express.json())
    server = app.listen(0, "127.0.0.1")
    await new Promise(r => server.once("listening", r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(() => {
    server.close()
  })

  const post = (message: unknown, device = DEVICE, rawOverride?: Buffer) => {
    const body = rawOverride ?? Buffer.from(JSON.stringify(message))
    const sig = computeSignature(deriveDeviceKey(MASTER, device), "POST", "/v2/ingest", body)
    return fetch(`${base}/v2/ingest?sig=${sig}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: body as any })
  }

  test("lote de 10 blocos com mais de 100 KB (limite do json global) é gravado como chegou", async () => {
    const msg = makeData({ firstSeq: 1, bytesPerChannel: 5000 }) // ~13 KB por bloco em base64, x10
    const raw = Buffer.from(JSON.stringify(msg))
    assert.ok(raw.length > 100 * 1024, `corpo de ${raw.length} bytes`)

    const res = await post(msg)
    assert.equal(res.status, 200)
    const json: any = await res.json()
    assert.equal(json.success, true)
    assert.equal(json.duplicate, false)

    const stored = [...store.objects.values()].find(b => b.length === raw.length)
    assert.ok(stored, "objeto do S3 com o mesmo tamanho")
    assert.deepEqual(stored, raw)
  })

  test("reenvio: 200 e duplicate", async () => {
    const res = await post(makeData({ firstSeq: 1, bytesPerChannel: 5000 }))
    assert.equal(res.status, 200)
    assert.equal(((await res.json()) as any).duplicate, true)
  })

  test("conteúdo diferente na mesma chave: 409", async () => {
    const res = await post(makeData({ firstSeq: 1, bytesPerChannel: 5000, fw: "2.0.0", withPos: false }))
    assert.equal(res.status, 409)
  })

  test("mensagem inválida (com assinatura válida): 400 e o motivo", async () => {
    const bad = makeData({ firstSeq: 11 })
    bad.blocks[0].bat = 9
    const res = await post(bad)
    assert.equal(res.status, 400)
    assert.match(((await res.json()) as any).error, /bat/)
  })

  test("JSON assinado mas sem device_id: 401, como antes", async () => {
    const res = await post({ v: 2, type: "finish" })
    assert.equal(res.status, 401)
  })

  test("equipamento bloqueado: 403, nada gravado", async () => {
    const before = store.batches.size
    const res = await post(makeData({ trip: "00000000-0000-4000-8000-0000000000bb", device: "DL-BLOQUEADO" }), "DL-BLOQUEADO")
    assert.equal(res.status, 403)
    assert.equal(store.batches.size, before)
  })

  test("assinatura errada: 401, nada gravado", async () => {
    const before = store.batches.size
    const msg = makeData({ firstSeq: 21 })
    const res = await fetch(`${base}/v2/ingest?sig=${"0".repeat(64)}`, { method: "POST", body: JSON.stringify(msg) })
    assert.equal(res.status, 401)
    assert.equal(store.batches.size, before)
  })

  test("finish pela rota", async () => {
    const res = await post(makeFinish({ finalSeq: 10 }))
    assert.equal(res.status, 200)
    assert.equal(store.trips.get(TRIP)!.status, "FINISHED")
  })

  test("falha do armazenamento: 500 e o reenvio funciona", async () => {
    const msg = makeData({ trip: "00000000-0000-4000-8000-0000000000cc", firstSeq: 1 })
    store.failNext.set("putBatch", new Error("simulated"))
    assert.equal((await post(msg)).status, 500)
    assert.equal((await post(msg)).status, 200)
  })
})

describe("POST /v2/ingest sem armazenamento configurado", () => {
  test("continua autenticando e respondendo 501 (comportamento do feat/v2-auth)", async () => {
    const app = express()
    app.use("/v2", createV2Router({ masterKey: MASTER, blocked: new Set() }))
    const server = app.listen(0, "127.0.0.1")
    await new Promise(r => server.once("listening", r))
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const body = Buffer.from(JSON.stringify(makeData()))
      const sig = computeSignature(deriveDeviceKey(MASTER, DEVICE), "POST", "/v2/ingest", body)
      const res = await fetch(`${base}/v2/ingest?sig=${sig}`, { method: "POST", body: body as any })
      assert.equal(res.status, 501)
      assert.equal(((await res.json()) as any).verified, true)
    } finally {
      server.close()
    }
  })
})
