import { isEmpty } from "./utils"

export type HTTPBatchResponse = {
  batch_id?: string | null
  batch_seq?: number | null
}

export type HTTPResponse = HTTPBatchResponse & {
  success: boolean
  error?: string | null
}

export type ResponseBatchContent = Omit<HTTPBatchResponse, 'success'>
export type ResponseContent = Omit<HTTPResponse, 'success'>

export const httpResponse = (response: ResponseContent): HTTPResponse => {
  const { error, batch_id = null, batch_seq = null } = response

  if (!isEmpty(error)) {
    return {
      success: false,
      batch_id: null,
      batch_seq: null,
      error,
    }
  }

  return {
    success: true,
    batch_id,
    batch_seq,
    error: null,
  }
}
