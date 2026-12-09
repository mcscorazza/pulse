import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { loadStorageSettings } from "./storage"

const FULL = { IMOV_RAW_BUCKET: "b", IMOV_TRIPS_TABLE: "imov_trips", IMOV_BATCHES_TABLE: "imov_trip_batches" }

describe("storage: variáveis de ambiente", () => {
  test("nenhuma: sem armazenamento (a rota só autentica)", () => {
    assert.equal(loadStorageSettings({}), null)
    assert.equal(loadStorageSettings({ IMOV_RAW_BUCKET: "" }), null)
  })

  test("as três: padrões de retenção e prefixo", () => {
    assert.deepEqual(loadStorageSettings(FULL), {
      bucket: "b",
      tripsTable: "imov_trips",
      batchesTable: "imov_trip_batches",
      retentionDays: 30,
      rawPrefix: "v2/raw",
    })
  })

  test("só parte delas: erro que diz o que falta", () => {
    assert.throws(() => loadStorageSettings({ IMOV_RAW_BUCKET: "b" }), /IMOV_TRIPS_TABLE, IMOV_BATCHES_TABLE/)
    assert.throws(() => loadStorageSettings({ IMOV_TRIPS_TABLE: "t", IMOV_BATCHES_TABLE: "u" }), /IMOV_RAW_BUCKET/)
  })

  test("retenção e prefixo configuráveis; retenção inválida é recusada", () => {
    const s = loadStorageSettings({ ...FULL, IMOV_RETENTION_DAYS: "14", IMOV_RAW_PREFIX: "x/raw" })
    assert.equal(s!.retentionDays, 14)
    assert.equal(s!.rawPrefix, "x/raw")
    for (const bad of ["0", "-1", "1.5", "abc", "99999"]) {
      assert.throws(() => loadStorageSettings({ ...FULL, IMOV_RETENTION_DAYS: bad }), /IMOV_RETENTION_DAYS/, bad)
    }
  })
})
