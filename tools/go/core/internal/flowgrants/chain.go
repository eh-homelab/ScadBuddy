// Package flowgrants holds the run grants' one chain check, which the flow reads and the
// gate's grant share.
package flowgrants

// InForce is a SQL boolean: whether the run grant whose id is the SQL expression grant, and
// every grant it inherits from (`parent_grant_id`), is in force, and the standing grant any
// of them was seeded from is still in force under the approval that seeded it. Both expiries
// are read by the database's clock. It is backend/scadbuddy/flows/store.py `chain_in_force`
// as one expression: false for a grant that is not there, and for a chain that does not
// reach its root within 64 parents, as Python's.
func InForce(grant string) string {
	return `(WITH RECURSIVE fg_chain AS (
		SELECT fg0.id, fg0.parent_grant_id, fg0.status, fg0.revoked_at, fg0.expires_at,
			fg0.standing_grant_id, fg0.standing_approval_id, 0 AS depth
		FROM flow_grants fg0 WHERE fg0.id = ` + grant + `
		UNION ALL SELECT fgn.id, fgn.parent_grant_id, fgn.status, fgn.revoked_at, fgn.expires_at,
			fgn.standing_grant_id, fgn.standing_approval_id, fgc.depth + 1
		FROM flow_grants fgn JOIN fg_chain fgc ON fgn.id = fgc.parent_grant_id
		WHERE fgc.depth < 64)
	SELECT count(*) > 0
		AND coalesce(bool_and(fgl.status = 'approved' AND fgl.revoked_at IS NULL
			AND fgl.expires_at IS NOT NULL AND fgl.expires_at > now()
			AND (fgl.standing_grant_id IS NULL OR coalesce(fgt.status = 'approved'
				AND fgt.revoked_at IS NULL AND fgt.expires_at > now()
				AND fgt.approval_id = fgl.standing_approval_id, false))), false)
		AND coalesce(bool_or(fgl.parent_grant_id IS NULL), false)
	FROM fg_chain fgl LEFT JOIN flow_trigger_grants fgt ON fgt.id = fgl.standing_grant_id)`
}
