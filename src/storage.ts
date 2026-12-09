import { createAwsStore } from "./aws"
import { DEFAULT_RETENTION_DAYS, IngestFn, createIngest } from "./ingest"

const REQUIRED = ["IMOV_RAW_BUCKET", "IMOV_TRIPS_TABLE", "IMOV_BATCHES_TABLE"] as const

export type StorageSettings = {
  bucket: string
  tripsTable: string
  batchesTable: string
  retentionDays: number
  rawPrefix: string
}

/**
 * Variáveis de ambiente do armazenamento v2:
 *   IMOV_RAW_BUCKET, IMOV_TRIPS_TABLE, IMOV_BATCHES_TABLE  (as três ou nenhuma)
 *   IMOV_RETENTION_DAYS (padrão 30), IMOV_RAW_PREFIX (padrão v2/raw)
 * Nenhuma: devolve null e a rota v2 só autentica (501). Parte delas: erro, para não subir
 * achando que grava quando não grava.
 */
export function loadStorageSettings(env: NodeJS.ProcessEnv): StorageSettings | null {
  const present = REQUIRED.filter(k => env[k])
  if (present.length === 0) return null
  if (present.length !== REQUIRED.length) {
    const missing = REQUIRED.filter(k => !env[k])
    throw new Error(`v2 storage is partly configured; missing: ${missing.join(", ")}`)
  }

  let retentionDays = DEFAULT_RETENTION_DAYS
  if (env.IMOV_RETENTION_DAYS !== undefined && env.IMOV_RETENTION_DAYS !== "") {
    retentionDays = Number(env.IMOV_RETENTION_DAYS)
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
      throw new Error("IMOV_RETENTION_DAYS must be an integer from 1 to 3650")
    }
  }

  return {
    bucket: env.IMOV_RAW_BUCKET as string,
    tripsTable: env.IMOV_TRIPS_TABLE as string,
    batchesTable: env.IMOV_BATCHES_TABLE as string,
    retentionDays,
    rawPrefix: env.IMOV_RAW_PREFIX || "v2/raw",
  }
}

export function createIngestFromEnv(env: NodeJS.ProcessEnv): IngestFn | undefined {
  const s = loadStorageSettings(env)
  if (s === null) return undefined
  const store = createAwsStore({ bucket: s.bucket, tripsTable: s.tripsTable, batchesTable: s.batchesTable })
  return createIngest(store, { retentionDays: s.retentionDays, rawPrefix: s.rawPrefix, log: m => console.error(`v2 ${m}`) })
}
