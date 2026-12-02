import { request } from './client'

/** One row of a scan batch as the assistant gets it (#9484): the agent's `scanBatch.ts` `Row`. */
export interface ScanBatchRow {
  code: string | null
  spool_id: string | null
  tag_uids: string[]
  summary: string
  tag: Record<string, unknown> | null
}

/**
 * #9484 — starts an assistant session whose first message lists the rows as data (the agent's
 * `POST /api/v1/ai/scan/batch`). A refusal is an `ApiError` whose `detail` is the sentence for the person.
 */
export const startScanBatch = (rows: ScanBatchRow[]) => request<{ session_id: string }>('/ai/scan/batch', { method: 'POST', body: JSON.stringify({ rows }) })
