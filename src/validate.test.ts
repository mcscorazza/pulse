import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { base64DecodedLength, parseMessage } from "./validate"
import { b64, makeData, makeFinish } from "./testData"

const bad = (message: unknown, part: string) => {
  const r = parseMessage(message)
  assert.equal(r.ok, false, `deveria recusar (${part})`)
  if (!r.ok) assert.ok(r.error.includes(part), `erro "${r.error}" não cita "${part}"`)
}

const mutate = (fn: (m: any) => void) => {
  const m = makeData()
  fn(m)
  return m
}

describe("validate: mensagem data", () => {
  test("mensagem válida passa, inclusive com 10 blocos e sem posição", () => {
    assert.equal(parseMessage(makeData()).ok, true)
    assert.equal(parseMessage(makeData({ blocks: 10, withPos: false })).ok, true) // o contrato fixa o máximo em 10
  })

  test("bloco com ts nulo e pos nula (sem hora e sem fix desde o boot)", () => {
    const m = mutate(m => {
      m.blocks[0].ts = null
      m.blocks[0].pos = null
      m.blocks[0].fix = false
    })
    assert.equal(parseMessage(m).ok, true)
  })

  test("seqs com buracos são aceitos (blocos perdidos); fora de ordem ou repetidos não", () => {
    assert.equal(parseMessage(makeData({ seqs: [5, 6, 9] })).ok, true)
    bad(makeData({ seqs: [5, 5] }), "blocks[1].seq")
    bad(makeData({ seqs: [6, 5] }), "blocks[1].seq")
    bad(makeData({ seqs: [0, 1] }), "blocks[0].seq")
  })

  test("campos de cabeçalho", () => {
    bad(mutate(m => (m.v = 3)), "v must be 2")
    bad(mutate(m => (m.type = "x")), "type")
    bad(mutate(m => (m.trip_id = "123")), "trip_id")
    bad(mutate(m => (m.device_id = "a b")), "device_id")
    bad(mutate(m => (m.fw = "")), "fw")
    bad(mutate(m => (m.fw = "x".repeat(33))), "fw")
    bad(mutate(m => (m.direction = "SIDEWAYS")), "direction")
  })

  test("config", () => {
    bad(mutate(m => (m.config.enc = "f32")), "enc")
    bad(mutate(m => (m.config.sg_hz = 0)), "sg_hz")
    bad(mutate(m => (m.config.acc_hz = 2.5)), "acc_hz")
    bad(mutate(m => (m.config.channels = [])), "channels")
    bad(mutate(m => (m.config.channels = Array.from({ length: 33 }, (_, i) => ({ id: "C" + i, unit: "mv", a: 1, b: 0 })))), "channels")
    bad(mutate(m => (m.config.channels[0].unit = "psi")), "unit")
    bad(mutate(m => (m.config.channels[0].a = "1")), "a and b")
    bad(mutate(m => (m.config.channels[1].id = "SG15")), "repeated")
    bad(mutate(m => (m.config.channels[0].id = "tem espaço")), "id")
  })

  test("blocos", () => {
    bad(mutate(m => (m.blocks = [])), "blocks")
    bad(makeData({ blocks: 11 }), "blocks")
    bad(mutate(m => (m.blocks[0].ts = -1)), "ts")
    bad(mutate(m => (m.blocks[0].ts = 1.5)), "ts")
    bad(mutate(m => (m.blocks[0].pos = [91, 0])), "pos")
    bad(mutate(m => (m.blocks[0].pos = [0, 181])), "pos")
    bad(mutate(m => (m.blocks[0].pos = [1])), "pos")
    bad(mutate(m => (m.blocks[0].fix = 1)), "fix")
    bad(mutate(m => (m.blocks[0].bat = 1.1)), "bat")
    bad(mutate(m => (m.blocks[0].bat = -0.1)), "bat")
  })

  test("data: um item por canal, base64 válido, amostras de 16 bits inteiras, tamanho máximo", () => {
    bad(mutate(m => (m.blocks[0].data = [b64(400)])), "one item per channel")
    bad(mutate(m => (m.blocks[0].data[0] = "não é base64!")), "base64")
    bad(mutate(m => (m.blocks[0].data[0] = "AAA")), "base64") // sem preenchimento
    bad(mutate(m => (m.blocks[0].data[0] = b64(401))), "16-bit")
    bad(mutate(m => (m.blocks[0].data[0] = b64(8194))), "larger")
    assert.equal(parseMessage(mutate(m => (m.blocks[0].data[0] = b64(8192)))).ok, true)
    assert.equal(parseMessage(mutate(m => (m.blocks[0].data[0] = ""))).ok, true) // canal sem amostras no bloco
  })

  test("o exemplo do contrato: xAnFCQ== são 2 amostras (4 bytes)", () => {
    assert.equal(base64DecodedLength("xAnFCQ=="), 4)
    assert.equal(base64DecodedLength(""), 0)
    assert.equal(base64DecodedLength("AAA="), 2)
    assert.equal(base64DecodedLength("AAAA"), 3)
  })

  test("entradas que não são objeto", () => {
    for (const x of [null, 1, "x", [], undefined]) bad(x, "JSON object")
  })
})

describe("validate: mensagem finish", () => {
  test("válida", () => {
    assert.equal(parseMessage(makeFinish()).ok, true)
    assert.equal(parseMessage(makeFinish({ finalSeq: 3605, lost: [10, 11, 3000] })).ok, true)
  })

  test("final_seq e lost_seqs", () => {
    bad(makeFinish({ finalSeq: 0 }), "final_seq")
    bad({ ...makeFinish(), final_seq: "20" }, "final_seq")
    bad({ ...makeFinish(), lost_seqs: "x" }, "lost_seqs")
    bad(makeFinish({ finalSeq: 20, lost: [21] }), "lost_seqs")
    bad(makeFinish({ finalSeq: 20, lost: [0] }), "lost_seqs")
    bad(makeFinish({ finalSeq: 20, lost: [5, 4] }), "increasing")
    bad(makeFinish({ finalSeq: 20, lost: [5, 5] }), "increasing")
    bad({ ...makeFinish(), lost_seqs: new Array(10001).fill(1) }, "more than")
  })
})
