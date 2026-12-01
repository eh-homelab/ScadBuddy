package fleet

import "regexp"

// The session page's redaction (#9414). Core holds no list of a session's secrets (fleetd
// uploads transcripts as they are, files.go), so it strips text of the shapes credentials
// have: provider keys and tokens by their published prefixes, ScadBuddy's own token prefixes
// (auth/caller.go `TokenPrefix`, `servicePrefix`; devices `TokenPrefix`), JSON Web Tokens,
// private key blocks, the value of an Authorization header, and the value of a key=value or
// key: value whose key names a secret. A secret of another shape is not found. The raw
// transcript (files/content, files/urls) is not redacted.

// Redacted is what a found credential becomes.
const Redacted = "[redacted]"

type shape struct {
	pattern *regexp.Regexp
	// keep is the submatch the replacement keeps before Redacted (a header's or a key's
	// name), 0 for none.
	keep int
}

var shapes = []shape{
	{pattern: regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)`)},
	{pattern: regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{16,}`)},
	{pattern: regexp.MustCompile(`\bsk-(?:proj-|live_|test_)?[A-Za-z0-9_-]{20,}`)},
	{pattern: regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}`)},
	{pattern: regexp.MustCompile(`\bgithub_pat_[A-Za-z0-9_]{30,}`)},
	{pattern: regexp.MustCompile(`\bglpat-[A-Za-z0-9_-]{20,}`)},
	{pattern: regexp.MustCompile(`\bxox[abposr]-[A-Za-z0-9-]{10,}`)},
	{pattern: regexp.MustCompile(`\b(?:AKIA|ASIA)[A-Z0-9]{16}\b`)},
	{pattern: regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{35}`)},
	{pattern: regexp.MustCompile(`\bdop_v1_[a-f0-9]{64}`)},
	{pattern: regexp.MustCompile(`\bops_[A-Za-z0-9_-]{40,}`)},
	{pattern: regexp.MustCompile(`\bsb(?:pat|svc|dev)_[A-Za-z0-9_-]{16,}`)},
	{pattern: regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`)},
	{pattern: regexp.MustCompile(`(?i)(\b(?:authorization|proxy-authorization|x-api-key|api-key)\s*[:=]\s*(?:bearer\s+|basic\s+|token\s+)?)[^\s"',;]{8,}`), keep: 1},
	{pattern: regexp.MustCompile(`(?i)(\bbearer\s+)[A-Za-z0-9._~+/=-]{16,}`), keep: 1},
	{pattern: regexp.MustCompile(`(?i)(\b[A-Za-z0-9_.-]*(?:password|passwd|secret|token|api_?key|access_?key|private_?key|client_?secret)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?)[^\s"',;&(){}\[\]<>]{8,}`), keep: 1},
}

// Redact is text with every credential shape replaced by Redacted.
func Redact(text string) string {
	for _, s := range shapes {
		if s.keep == 0 {
			text = s.pattern.ReplaceAllLiteralString(text, Redacted)
			continue
		}
		text = s.pattern.ReplaceAllString(text, "${"+string(rune('0'+s.keep))+"}"+Redacted)
	}
	return text
}
