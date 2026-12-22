package fleet

import "github.com/eh-homelab/ScadBuddy/tools/go/core/internal/credshape"

// The session page's redaction (#9414). Core holds no list of a session's secrets (fleetd
// uploads transcripts as they are, files.go), so it strips text of the shapes credentials
// have (internal/credshape). The raw transcript (files/content, files/urls) is not redacted.

// Redacted is what a found credential becomes.
const Redacted = credshape.Redacted

// Redact is text with every credential shape replaced by Redacted.
func Redact(text string) string { return credshape.Redact(text) }
