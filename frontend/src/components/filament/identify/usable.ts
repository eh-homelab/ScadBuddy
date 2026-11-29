import type { Spool } from '../../../api/filament'
import { spoolCode } from '../../../lib/homeReturns'

/** The spool, or why it cannot be the one: an archived spool is in no box. */
export const usable = (spool: Spool, allowArchived = false): Spool | string => (spool.archived_at && !allowArchived ? `${spoolCode(spool)} is archived.` : spool)
