import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { PutObjectCommand } from "@aws-sdk/client-s3"
import { GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb"
import { createAwsStore } from "./aws"
import type { BatchItem } from "./ingest"

/**
 * O adaptador é testado contra clientes falsos que guardam os comandos: confere o que seria
 * enviado à AWS (tabela, chave, expressões e condições). Não fala com a AWS de verdade.
 */

const CONFIG = { bucket: "bucket-x", tripsTable: "imov_trips", batchesTable: "imov_trip_batches" }
const TRIP = "00000000-0000-4000-8000-000000000001"

function fakeClients(handler: (command: any) => any = () => ({})) {
  const s3: any[] = []
  const doc: any[] = []
  return {
    s3Commands: s3,
    docCommands: doc,
    clients: {
      s3: { send: async (c: any) => (s3.push(c), handler(c)) },
      doc: { send: async (c: any) => (doc.push(c), handler(c)) },
    },
  }
}

const conditionFailure = () => Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" })

const ITEM: BatchItem = {
  trip_id: TRIP,
  seq: 11,
  seq_last: 20,
  seqs: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
  n_blocks: 10,
  device_id: "DL-EXEMPLO",
  content_hash: "a".repeat(64),
  s3_key: "v2/raw/x.json",
  bytes: 105000,
  fw: "2.0.0",
  received_at: 1800000000,
  expires_at: 1802592000,
}

describe("aws: S3", () => {
  test("PutObject com bucket, chave, corpo e tipo", async () => {
    const f = fakeClients()
    await createAwsStore(CONFIG, f.clients).putRaw("v2/raw/a.json", Buffer.from("{}"))
    assert.equal(f.s3Commands.length, 1)
    const c = f.s3Commands[0]
    assert.ok(c instanceof PutObjectCommand)
    assert.deepEqual(
      { Bucket: c.input.Bucket, Key: c.input.Key, ContentType: c.input.ContentType },
      { Bucket: "bucket-x", Key: "v2/raw/a.json", ContentType: "application/json" }
    )
    assert.deepEqual(c.input.Body, Buffer.from("{}"))
  })

  test("erro do S3 sobe para o ingest (vira 500)", async () => {
    const f = fakeClients(() => {
      throw new Error("AccessDenied")
    })
    await assert.rejects(createAwsStore(CONFIG, f.clients).putRaw("k", Buffer.from("x")), /AccessDenied/)
  })
})

describe("aws: imov_trip_batches", () => {
  test("putBatch: item inteiro com TTL em expires_at e condição de não existir", async () => {
    const f = fakeClients()
    assert.equal(await createAwsStore(CONFIG, f.clients).putBatch(ITEM), "created")
    const c = f.docCommands[0]
    assert.ok(c instanceof PutCommand)
    assert.equal(c.input.TableName, "imov_trip_batches")
    assert.deepEqual(c.input.Item, ITEM)
    assert.equal(c.input.Item!.expires_at, 1802592000)
    assert.equal(c.input.ConditionExpression, "attribute_not_exists(#trip)")
    assert.deepEqual(c.input.ExpressionAttributeNames, { "#trip": "trip_id" })
    // O corpo da mensagem nunca vai para o DynamoDB.
    for (const k of ["blocks", "config", "data"]) assert.equal(k in c.input.Item!, false, k)
  })

  test("putBatch: condição falha = já existe", async () => {
    const f = fakeClients(() => {
      throw conditionFailure()
    })
    assert.equal(await createAwsStore(CONFIG, f.clients).putBatch(ITEM), "exists")
  })

  test("putBatch: outro erro sobe", async () => {
    const f = fakeClients(() => {
      throw Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" })
    })
    await assert.rejects(createAwsStore(CONFIG, f.clients).putBatch(ITEM), /throttled/)
  })

  test("getBatch: leitura consistente pela chave trip_id + seq", async () => {
    const f = fakeClients(() => ({ Item: { content_hash: "abc" } }))
    assert.deepEqual(await createAwsStore(CONFIG, f.clients).getBatch(TRIP, 11), { content_hash: "abc" })
    const c = f.docCommands[0]
    assert.ok(c instanceof GetCommand)
    assert.equal(c.input.TableName, "imov_trip_batches")
    assert.deepEqual(c.input.Key, { trip_id: TRIP, seq: 11 })
    assert.equal(c.input.ConsistentRead, true)
  })

  test("getBatch: sem item devolve null", async () => {
    const f = fakeClients(() => ({}))
    assert.equal(await createAwsStore(CONFIG, f.clients).getBatch(TRIP, 11), null)
  })
})

describe("aws: imov_trips", () => {
  test("claimTrip: cria ou confirma o dono; recusa se for de outro", async () => {
    const f = fakeClients()
    assert.equal(await createAwsStore(CONFIG, f.clients).claimTrip(TRIP, "DL-A", 1800000000), true)
    const c = f.docCommands[0]
    assert.ok(c instanceof UpdateCommand)
    assert.equal(c.input.TableName, "imov_trips")
    assert.deepEqual(c.input.Key, { trip_id: TRIP })
    assert.equal(c.input.ConditionExpression, "attribute_not_exists(#dev) OR #dev = :dev")
    assert.match(c.input.UpdateExpression!, /if_not_exists\(#created/)
    assert.match(c.input.UpdateExpression!, /if_not_exists\(#st, :open\)/)
    assert.equal(c.input.ExpressionAttributeNames!["#st"], "status") // "status" é palavra reservada
    assert.equal(c.input.ExpressionAttributeValues![":open"], "OPEN")

    const g = fakeClients(() => {
      throw conditionFailure()
    })
    assert.equal(await createAwsStore(CONFIG, g.clients).claimTrip(TRIP, "DL-B", 1), false)
  })

  test("advancePointer: só avança se last_seq for maior; perder a corrida não é erro", async () => {
    const f = fakeClients(() => {
      throw conditionFailure()
    })
    await createAwsStore(CONFIG, f.clients).advancePointer(TRIP, {
      last_seq: 20,
      received_at: 1800000000,
      fw: "2.0.0",
      direction: "A_TO_B",
      current_pos: [-10.5, -50.25],
      current_fix: true,
      current_ts: 1760000020,
    })
    const c = f.docCommands[0]
    assert.ok(c instanceof UpdateCommand)
    assert.equal(c.input.ConditionExpression, "attribute_not_exists(#last) OR #last < :last")
    assert.equal(c.input.ExpressionAttributeValues![":last"], 20)
    assert.deepEqual(c.input.ExpressionAttributeValues![":pos"], [-10.5, -50.25])
    assert.match(c.input.UpdateExpression!, /^SET /)
    // Todo nome de atributo da expressão tem placeholder declarado, e todo placeholder é usado.
    const expr = c.input.UpdateExpression! + " " + c.input.ConditionExpression!
    for (const n of Object.keys(c.input.ExpressionAttributeNames!)) assert.ok(expr.includes(n), n)
    for (const v of Object.keys(c.input.ExpressionAttributeValues!)) assert.ok(expr.includes(v), v)
  })

  test("advancePointer sem posição não grava current_*", async () => {
    const f = fakeClients()
    await createAwsStore(CONFIG, f.clients).advancePointer(TRIP, { last_seq: 20, received_at: 1, fw: "2.0.0", direction: "A_TO_B" })
    const c = f.docCommands[0]
    assert.ok(!c.input.UpdateExpression!.includes("#pos"))
    assert.equal(c.input.ExpressionAttributeValues![":pos"], undefined)
  })

  test("advancePointer: outro erro sobe", async () => {
    const f = fakeClients(() => {
      throw new Error("throttled")
    })
    await assert.rejects(
      createAwsStore(CONFIG, f.clients).advancePointer(TRIP, { last_seq: 1, received_at: 1, fw: "x", direction: "A_TO_B" }),
      /throttled/
    )
  })

  test("setStartPos: if_not_exists, sem condição que possa falhar", async () => {
    const f = fakeClients()
    await createAwsStore(CONFIG, f.clients).setStartPos(TRIP, [1, 2])
    const c = f.docCommands[0]
    assert.equal(c.input.UpdateExpression, "SET #sp = if_not_exists(#sp, :pos)")
    assert.equal(c.input.ConditionExpression, undefined)
  })

  test("finishTrip: condição cobre dono, final_seq idêntico ou ausente, e viagem não processada", async () => {
    const f = fakeClients()
    assert.equal(await createAwsStore(CONFIG, f.clients).finishTrip(TRIP, "DL-A", 20, [3, 4], 1800000000), "ok")
    const c = f.docCommands[0]
    const cond = c.input.ConditionExpression!
    assert.match(cond, /attribute_not_exists\(#dev\) OR #dev = :dev/)
    assert.match(cond, /attribute_not_exists\(#fs\) OR \(#fs = :fs AND #lost = :lost\)/)
    assert.match(cond, /attribute_not_exists\(#st\) OR #st <> :processed/)
    assert.deepEqual(c.input.ExpressionAttributeValues![":lost"], [3, 4])
    assert.equal(c.input.ExpressionAttributeValues![":finished"], "FINISHED")
    assert.match(c.input.UpdateExpression!, /if_not_exists\(#fin, :now\)/)
  })

  test("finishTrip recusado: lê a viagem para dizer por quê", async () => {
    const run = async (trip: any) => {
      let n = 0
      const f = fakeClients(() => {
        if (n++ === 0) throw conditionFailure()
        return { Item: trip }
      })
      return createAwsStore(CONFIG, f.clients).finishTrip(TRIP, "DL-A", 20, [3, 4], 1)
    }
    assert.equal(await run({ device_id: "DL-B", final_seq: 20, lost_seqs: [3, 4] }), "foreign")
    assert.equal(await run({ device_id: "DL-A", final_seq: 21, lost_seqs: [3, 4] }), "conflict")
    assert.equal(await run({ device_id: "DL-A", final_seq: 20, lost_seqs: [3] }), "conflict")
    // Reenvio idêntico de uma viagem já processada (a condição recusa pelo status): sucesso.
    assert.equal(await run({ device_id: "DL-A", final_seq: 20, lost_seqs: [3, 4], status: "PROCESSED" }), "ok")
    assert.equal(await run(undefined), "conflict")
  })
})
