import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3"
import { DynamoDBClient } from "@aws-sdk/client-dynamodb"
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb"
import { BatchItem, FinishOutcome, Pointer, Position, Store } from "./ingest"

/**
 * Implementação de Store sobre S3 e DynamoDB (docs/CONTRATO_V2.md, seção 9).
 *
 * Tabelas:
 *   imov_trips         chave trip_id (S). Índice statusIndex: status (S) + created_at (N).
 *   imov_trip_batches  chave trip_id (S) + seq (N). TTL no atributo expires_at.
 *
 * Todo nome de atributo vai por placeholder (#...) nas expressões: várias palavras comuns
 * (status, hash...) são reservadas no DynamoDB.
 */

export type AwsStoreConfig = {
  bucket: string
  tripsTable: string
  batchesTable: string
}

type Sender = { send: (command: any) => Promise<any> }

export type AwsClients = { s3?: Sender; doc?: Sender }

const isConditionFailure = (e: any): boolean => e?.name === "ConditionalCheckFailedException"

const sameList = (a: unknown, b: number[]): boolean =>
  Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i])

export function createAwsStore(config: AwsStoreConfig, clients: AwsClients = {}): Store {
  const s3: Sender = clients.s3 ?? new S3Client({})
  const doc: Sender =
    clients.doc ?? DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } })

  return {
    async claimTrip(tripId: string, deviceId: string, now: number): Promise<boolean> {
      try {
        await doc.send(
          new UpdateCommand({
            TableName: config.tripsTable,
            Key: { trip_id: tripId },
            UpdateExpression: "SET #dev = :dev, #created = if_not_exists(#created, :now), #st = if_not_exists(#st, :open)",
            ConditionExpression: "attribute_not_exists(#dev) OR #dev = :dev",
            ExpressionAttributeNames: { "#dev": "device_id", "#created": "created_at", "#st": "status" },
            ExpressionAttributeValues: { ":dev": deviceId, ":now": now, ":open": "OPEN" },
          })
        )
        return true
      } catch (e) {
        if (isConditionFailure(e)) return false
        throw e
      }
    },

    async putRaw(key: string, body: Buffer): Promise<void> {
      await s3.send(new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: body, ContentType: "application/json" }))
    },

    async putBatch(item: BatchItem): Promise<"created" | "exists"> {
      try {
        await doc.send(
          new PutCommand({
            TableName: config.batchesTable,
            Item: item,
            ConditionExpression: "attribute_not_exists(#trip)",
            ExpressionAttributeNames: { "#trip": "trip_id" },
          })
        )
        return "created"
      } catch (e) {
        if (isConditionFailure(e)) return "exists"
        throw e
      }
    },

    async getBatch(tripId: string, seq: number): Promise<{ content_hash: string } | null> {
      const out = await doc.send(
        new GetCommand({ TableName: config.batchesTable, Key: { trip_id: tripId, seq }, ConsistentRead: true })
      )
      return out?.Item?.content_hash ? { content_hash: out.Item.content_hash as string } : null
    },

    async advancePointer(tripId: string, p: Pointer): Promise<void> {
      const names: Record<string, string> = {
        "#last": "last_seq",
        "#recv": "last_received_at",
        "#fw": "fw",
        "#dir": "direction",
      }
      const values: Record<string, unknown> = { ":last": p.last_seq, ":recv": p.received_at, ":fw": p.fw, ":dir": p.direction }
      const sets = ["#last = :last", "#recv = :recv", "#fw = :fw", "#dir = :dir"]

      if (p.current_pos !== undefined) {
        names["#pos"] = "current_pos"
        values[":pos"] = p.current_pos
        sets.push("#pos = :pos")
        if (p.current_fix !== undefined) {
          names["#fix"] = "current_fix"
          values[":fix"] = p.current_fix
          sets.push("#fix = :fix")
        }
        if (p.current_ts !== undefined) {
          names["#cts"] = "current_ts"
          values[":cts"] = p.current_ts
          sets.push("#cts = :cts")
        }
      }

      try {
        await doc.send(
          new UpdateCommand({
            TableName: config.tripsTable,
            Key: { trip_id: tripId },
            UpdateExpression: "SET " + sets.join(", "),
            ConditionExpression: "attribute_not_exists(#last) OR #last < :last",
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          })
        )
      } catch (e) {
        // Já há um lote mais novo: o ponteiro não anda para trás.
        if (!isConditionFailure(e)) throw e
      }
    },

    async setStartPos(tripId: string, pos: Position): Promise<void> {
      await doc.send(
        new UpdateCommand({
          TableName: config.tripsTable,
          Key: { trip_id: tripId },
          UpdateExpression: "SET #sp = if_not_exists(#sp, :pos)",
          ExpressionAttributeNames: { "#sp": "start_pos" },
          ExpressionAttributeValues: { ":pos": pos },
        })
      )
    },

    async finishTrip(tripId: string, deviceId: string, finalSeq: number, lostSeqs: number[], now: number): Promise<FinishOutcome> {
      try {
        await doc.send(
          new UpdateCommand({
            TableName: config.tripsTable,
            Key: { trip_id: tripId },
            UpdateExpression: "SET #fs = :fs, #lost = :lost, #fin = if_not_exists(#fin, :now), #st = :finished",
            // Mesmo equipamento; nenhum final_seq gravado ou idêntico ao recebido; viagem ainda não processada.
            ConditionExpression:
              "(attribute_not_exists(#dev) OR #dev = :dev) AND (attribute_not_exists(#fs) OR (#fs = :fs AND #lost = :lost)) AND (attribute_not_exists(#st) OR #st <> :processed)",
            ExpressionAttributeNames: {
              "#dev": "device_id",
              "#fs": "final_seq",
              "#lost": "lost_seqs",
              "#fin": "finished_at",
              "#st": "status",
            },
            ExpressionAttributeValues: {
              ":dev": deviceId,
              ":fs": finalSeq,
              ":lost": lostSeqs,
              ":now": now,
              ":finished": "FINISHED",
              ":processed": "PROCESSED",
            },
          })
        )
        return "ok"
      } catch (e) {
        if (!isConditionFailure(e)) throw e
      }

      // Recusado: descobrir por quê. Um reenvio idêntico de uma viagem já processada é sucesso.
      const out = await doc.send(new GetCommand({ TableName: config.tripsTable, Key: { trip_id: tripId }, ConsistentRead: true }))
      const trip = out?.Item
      if (trip && trip.device_id !== deviceId) return "foreign"
      if (trip && trip.final_seq === finalSeq && sameList(trip.lost_seqs, lostSeqs)) return "ok"
      return "conflict"
    },
  }
}
