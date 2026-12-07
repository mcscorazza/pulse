import { createHmac, timingSafeEqual } from "crypto"

/**
 * Autenticação das mensagens do datalogger (docs/CONTRATO_V2.md, seção 5.1).
 *
 * chave_do_equipamento = HMAC-SHA256(chave_mestra, device_id)
 * assinatura           = HMAC-SHA256(chave_do_equipamento, "POST\n" + caminho + "\n" + corpo)
 *
 * O corpo entra byte a byte, como chegou: nada de reserializar o JSON.
 */

export const SIGNATURE_HEX_LENGTH = 64

/** O device_id vira entrada de HMAC e aparece em log: aceitar só um conjunto simples. */
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

export function deriveDeviceKey(masterKey: Buffer, deviceId: string): Buffer {
  return createHmac("sha256", masterKey).update(deviceId, "utf8").digest()
}

export function computeSignature(deviceKey: Buffer, method: string, path: string, body: Buffer): string {
  return createHmac("sha256", deviceKey)
    .update(`${method}\n${path}\n`, "utf8")
    .update(body)
    .digest("hex")
}

/** Só hexadecimal minúsculo de 64 caracteres; qualquer outra coisa é recusada antes da conta. */
export function isWellFormedSignature(value: unknown): value is string {
  return typeof value === "string" && value.length === SIGNATURE_HEX_LENGTH && /^[0-9a-f]+$/.test(value)
}

export function signaturesMatch(received: string, expected: string): boolean {
  if (!isWellFormedSignature(received) || !isWellFormedSignature(expected)) {
    return false
  }
  return timingSafeEqual(Buffer.from(received, "hex"), Buffer.from(expected, "hex"))
}

/**
 * Lê o corpo AINDA NÃO CONFIÁVEL só para achar o device_id e escolher a chave.
 * Nada do que foi lido pode ser usado antes de a assinatura conferir.
 */
function peek(body: Buffer): { deviceId: string; message: unknown } | null {
  try {
    const message = JSON.parse(body.toString("utf8"))
    const id = (message as any)?.device_id
    return typeof id === "string" && DEVICE_ID_PATTERN.test(id) ? { deviceId: id, message } : null
  } catch {
    return null
  }
}

export type AuthResult =
  | { ok: true; deviceId: string; message: unknown }
  | { ok: false; status: 401 | 403 }

/**
 * Confere a assinatura. 401 para qualquer falha (sem dizer o motivo ao cliente);
 * 403 só para equipamento bloqueado, e só depois de a assinatura valer, para que quem
 * não tem chave não consiga descobrir quais equipamentos estão bloqueados.
 */
export function authenticate(
  masterKey: Buffer,
  blocked: ReadonlySet<string>,
  method: string,
  path: string,
  body: Buffer,
  signature: unknown
): AuthResult {
  const peeked = peek(body)
  if (peeked === null || !isWellFormedSignature(signature)) {
    return { ok: false, status: 401 }
  }
  const { deviceId, message } = peeked

  const expected = computeSignature(deriveDeviceKey(masterKey, deviceId), method, path, body)
  if (!signaturesMatch(signature, expected)) {
    return { ok: false, status: 401 }
  }

  if (blocked.has(deviceId)) {
    return { ok: false, status: 403 }
  }

  return { ok: true, deviceId, message }
}

/** SVX_MASTER_KEY: texto com pelo menos 32 caracteres. Sem ela o servidor não sobe. */
export function loadMasterKey(env: NodeJS.ProcessEnv): Buffer {
  const value = env.SVX_MASTER_KEY
  if (!value || value.length < 32) {
    throw new Error("SVX_MASTER_KEY must be set with at least 32 characters")
  }
  return Buffer.from(value, "utf8")
}

/** BLOCKED_DEVICES: ids separados por vírgula. Provisório até existir a tabela de equipamentos. */
export function loadBlockedDevices(env: NodeJS.ProcessEnv): Set<string> {
  return new Set(
    (env.BLOCKED_DEVICES ?? "")
      .split(",")
      .map(s => s.trim())
      .filter(s => s.length > 0)
  )
}
