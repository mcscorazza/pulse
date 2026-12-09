import express, { NextFunction, Request, Response } from "express"
import { authenticate } from "./auth"
import type { IngestFn } from "./ingest"

/** Limite do corpo da rota v2. O lote de 10 blocos tem ~105 KB; o módulo aceita até 1.024.000 bytes. */
export const V2_BODY_LIMIT = "1mb"

export type V2Options = {
  masterKey: Buffer
  blocked: ReadonlySet<string>
  /** Gravação (ingest.ts). Sem ela a rota só autentica e responde 501. */
  ingest?: IngestFn
}

declare module "express-serve-static-core" {
  interface Request {
    deviceId?: string
    rawBody?: Buffer
    message?: unknown
  }
}

/**
 * Rota /v2. Precisa ser montada ANTES do express.json() global: ele consome o corpo
 * (limite padrão de 100 KB) e a assinatura só vale sobre os bytes originais.
 */
export function createV2Router({ masterKey, blocked, ingest }: V2Options): express.Router {
  const router = express.Router()

  // Corpo bruto, qualquer Content-Type.
  router.use(express.raw({ type: () => true, limit: V2_BODY_LIMIT }))

  router.post("/ingest", (req: Request, res: Response, next: NextFunction) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
    const path = req.originalUrl.split("?")[0]

    const result = authenticate(masterKey, blocked, req.method, path, body, req.query.sig)
    if (!result.ok) {
      res.status(result.status).json({ success: false, error: result.status === 403 ? "Forbidden" : "Unauthorized" })
      return
    }

    req.deviceId = result.deviceId
    req.rawBody = body
    req.message = result.message
    next()
  })

  // Daqui em diante a mensagem é autêntica.
  router.post("/ingest", async (req: Request, res: Response) => {
    const raw = req.rawBody as Buffer
    if (ingest) {
      const result = await ingest(req.deviceId as string, req.message, raw)
      console.log(`v2 ingest: device=${req.deviceId} bytes=${raw.length} status=${result.status}`)
      res.status(result.status).json(result.body)
      return
    }

    // Sem armazenamento configurado: só prova que a assinatura confere.
    console.log(`v2 ingest authenticated: device=${req.deviceId} bytes=${raw.length}`)
    res.status(501).json({
      success: false,
      error: "Not implemented",
      verified: true,
      bytes: (req.rawBody as Buffer).length,
    })
  })

  router.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (err?.type === "entity.too.large") {
      res.status(413).json({ success: false, error: "Payload too large" })
      return
    }
    next(err)
  })

  return router
}
