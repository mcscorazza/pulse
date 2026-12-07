import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { createHmac } from "crypto"
import express from "express"
import type { Server } from "http"
import type { AddressInfo } from "net"
import { computeSignature, deriveDeviceKey, loadBlockedDevices, loadMasterKey, signaturesMatch } from "./auth"
import { createV2Router } from "./v2"

// Vetor do contrato (docs/CONTRATO_V2.md, 5.1), gerado pelo Python e conferido pelo
// código C do firmware (tests/hmac). Valores de exemplo, sem uso real.
const MASTER = Buffer.from("chave-mestra-de-exemplo")
const DEVICE = "DL-EXEMPLO"
const KEY_HEX = "81a06ae6c5d13db45f70020875163112e9e100e23db8825d4edd5c3744bc6bb8"
const BODY = '{"v":2,"type":"finish","device_id":"DL-EXEMPLO"}'
const SIG = "8463b10efddba04b249345c7f3be3907361e00c3955bdbc6ef72ea8dfa1b36a7"

describe("auth: vetor do contrato", () => {
  test("chave do equipamento", () => {
    assert.equal(deriveDeviceKey(MASTER, DEVICE).toString("hex"), KEY_HEX)
  })

  test("assinatura", () => {
    const key = deriveDeviceKey(MASTER, DEVICE)
    assert.equal(computeSignature(key, "POST", "/v2/ingest", Buffer.from(BODY)), SIG)
  })

  test("comparação rejeita formatos inválidos sem lançar erro", () => {
    for (const bad of ["", "abc", SIG.toUpperCase(), SIG + "0", SIG.slice(1), "z".repeat(64)]) {
      assert.equal(signaturesMatch(bad, SIG), false, bad)
    }
    assert.equal(signaturesMatch(SIG, SIG), true)
  })
})

describe("auth: configuração", () => {
  test("chave mestra curta ou ausente é recusada", () => {
    assert.throws(() => loadMasterKey({}))
    assert.throws(() => loadMasterKey({ SVX_MASTER_KEY: "curta" }))
    assert.equal(loadMasterKey({ SVX_MASTER_KEY: "x".repeat(32) }).length, 32)
  })

  test("lista de bloqueio", () => {
    assert.deepEqual([...loadBlockedDevices({ BLOCKED_DEVICES: " A , B,, " })], ["A", "B"])
    assert.equal(loadBlockedDevices({}).size, 0)
  })
})

describe("POST /v2/ingest", () => {
  let server: Server
  let base: string

  before(async () => {
    const app = express()
    // O mesmo json global do index.ts, DEPOIS do router v2, como em produção.
    app.use("/v2", createV2Router({ masterKey: MASTER, blocked: new Set(["DL-BLOQUEADO"]) }))
    app.use(express.json())
    server = app.listen(0, "127.0.0.1")
    await new Promise(r => server.once("listening", r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(() => {
    server.close()
  })

  const sign = (device: string, body: string | Buffer, path = "/v2/ingest") =>
    computeSignature(deriveDeviceKey(MASTER, device), "POST", path, Buffer.from(body))

  const post = (query: string, body: string | Buffer, headers: Record<string, string> = {}) =>
    fetch(`${base}/v2/ingest${query}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: body as any,
    })

  test("vetor do contrato é aceito e chega autenticado", async () => {
    const res = await post(`?sig=${SIG}`, BODY)
    assert.equal(res.status, 501) // autêntico; a gravação (parte 2) não existe
    const json: any = await res.json()
    assert.equal(json.verified, true)
    assert.equal(json.bytes, Buffer.byteLength(BODY))
  })

  test("sem assinatura: 401", async () => {
    assert.equal((await post("", BODY)).status, 401)
  })

  test("assinatura vazia, curta, em maiúsculas ou repetida: 401", async () => {
    for (const q of ["?sig=", "?sig=abc", `?sig=${SIG.toUpperCase()}`, `?sig=${SIG}&sig=${SIG}`]) {
      assert.equal((await post(q, BODY)).status, 401, q)
    }
  })

  test("corpo alterado em um byte: 401", async () => {
    const tampered = BODY.replace('"v":2', '"v":3')
    assert.equal((await post(`?sig=${SIG}`, tampered)).status, 401)
  })

  test("espaço extra no JSON muda os bytes: 401 (não se reserializa)", async () => {
    assert.equal((await post(`?sig=${SIG}`, BODY.replace(",", ", "))).status, 401)
  })

  test("assinatura de outro equipamento: 401", async () => {
    const other = '{"v":2,"type":"finish","device_id":"DL-OUTRO"}'
    // assinou o corpo do DL-OUTRO com a chave do DL-EXEMPLO
    const wrong = computeSignature(deriveDeviceKey(MASTER, DEVICE), "POST", "/v2/ingest", Buffer.from(other))
    assert.equal((await post(`?sig=${wrong}`, other)).status, 401)
    assert.equal((await post(`?sig=${sign("DL-OUTRO", other)}`, other)).status, 501)
  })

  test("assinatura de outro caminho: 401", async () => {
    assert.equal((await post(`?sig=${sign(DEVICE, BODY, "/v2/outro")}`, BODY)).status, 401)
  })

  test("chave mestra errada: 401", async () => {
    const forged = createHmac("sha256", createHmac("sha256", "outra-chave-mestra").update(DEVICE).digest())
      .update("POST\n/v2/ingest\n")
      .update(BODY)
      .digest("hex")
    assert.equal((await post(`?sig=${forged}`, BODY)).status, 401)
  })

  test("device_id ausente, inválido ou não textual: 401", async () => {
    for (const body of ['{"v":2}', '{"device_id":""}', '{"device_id":5}', '{"device_id":"a b"}', "não é json", ""]) {
      assert.equal((await post(`?sig=${SIG}`, body)).status, 401, body)
    }
  })

  test("equipamento bloqueado: 403 só com assinatura válida", async () => {
    const body = '{"v":2,"type":"finish","device_id":"DL-BLOQUEADO"}'
    assert.equal((await post(`?sig=${sign("DL-BLOQUEADO", body)}`, body)).status, 403)
    // sem chave, não dá para descobrir que ele está bloqueado
    assert.equal((await post(`?sig=${SIG}`, body)).status, 401)
  })

  test("JSON inválido não identifica equipamento: 401, mesmo com assinatura calculada", async () => {
    const body = '{"device_id":"DL-EXEMPLO",'
    assert.equal((await post(`?sig=${sign(DEVICE, body)}`, body)).status, 401)
  })

  test("Content-Type não importa", async () => {
    const res = await post(`?sig=${SIG}`, BODY, { "Content-Type": "text/plain" })
    assert.equal(res.status, 501)
  })

  test("lote de 105 KB passa (o json global de 100 KB não o consome)", async () => {
    const pad = "A".repeat(105_000)
    const body = JSON.stringify({ v: 2, type: "data", device_id: DEVICE, pad })
    assert.ok(body.length > 105_000)
    const res = await post(`?sig=${sign(DEVICE, body)}`, body)
    assert.equal(res.status, 501)
    assert.equal(((await res.json()) as any).bytes, body.length)
  })

  test("acima de 1 MB: 413", async () => {
    const body = JSON.stringify({ device_id: DEVICE, pad: "A".repeat(1_100_000) })
    assert.equal((await post(`?sig=${sign(DEVICE, body)}`, body)).status, 413)
  })

  test("outras rotas continuam com o json global", async () => {
    // o router v2 não deve engolir rotas fora de /v2
    const res = await fetch(`${base}/fora`, { method: "POST" })
    assert.equal(res.status, 404)
  })
})
