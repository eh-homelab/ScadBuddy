import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** The copies of the backend's flow migrations (`test/backendFlowMigrations.test.ts` keeps them equal). */
export const BACKEND_FLOW_MIGRATIONS = fileURLToPath(new URL('../fixtures/backend-flow-migrations/', import.meta.url))

/**
 * Applies the backend's flow migrations, in name order, to a test database. The flow grants'
 * triggers publish `needs_you.changed` through the backend's event log (#9258,
 * `*_needs_you_flow_events.sql`), which these databases do not have, so a stand-in for its
 * `scadbuddy_publish_event` comes first and publishes nothing.
 */
export async function applyBackendFlowMigrations(sql: { unsafe(query: string): PromiseLike<unknown> }): Promise<void> {
  await sql.unsafe(`CREATE FUNCTION scadbuddy_publish_event(kind text, fields jsonb) RETURNS bigint LANGUAGE sql AS 'SELECT 0::bigint'`)
  for (const file of readdirSync(BACKEND_FLOW_MIGRATIONS).sort()) await sql.unsafe(readFileSync(`${BACKEND_FLOW_MIGRATIONS}${file}`, 'utf8'))
}
