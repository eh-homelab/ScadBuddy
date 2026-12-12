package filamentpresets

import (
	"strings"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
)

// credentialKeys and credentialParts are core/credentials.py's CREDENTIAL_KEYS and
// _CREDENTIAL_PARTS: Bambu Studio's print-host credential keys, and the parts of a key's
// name that make it one too.
var (
	credentialKeys  = map[string]bool{"printhost_apikey": true, "printhost_password": true, "printhost_user": true}
	credentialParts = []string{"apikey", "password", "secret", "token"}
)

// IsCredential is core/credentials.py is_credential: whether key names a print-host
// credential, matched on Python's key.lower().
//
// Python's str.lower() is the full Unicode mapping. For U+0130 (İ) it gives "i" and a
// combining dot above (U+0307, SpecialCasing.txt), the one unconditional lowercase mapping
// longer than one rune. Go's strings.ToLower gives the simple mapping, a plain "i", so
// "PRİNTHOST_APİKEY" would hold "apikey" in Go and not in Python. U+0130 is spelled as
// Python lowers it first; every other rune lowers alike in both.
func IsCredential(key string) bool {
	lowered := strings.ToLower(strings.ReplaceAll(key, "İ", "i̇"))
	if credentialKeys[lowered] {
		return true
	}
	for _, part := range credentialParts {
		if strings.Contains(lowered, part) {
			return true
		}
	}
	return false
}

// hostSideKeys and hostSidePrefixes are bambuddy/process_overrides.py's HOST_SIDE_KEYS and
// _HOST_SIDE_PREFIXES: the Bambu Studio settings that run a command, name a file or path, or
// reach a print host, which no slice takes. TestIsHostSideMatchesPython holds them to
// Python's through backend/tests/fixtures/filament-preset-vectors.json.
var (
	hostSideKeys = map[string]bool{
		"post_process": true, "filename_format": true, "bed_custom_texture": true, "bed_custom_model": true,
		"printhost_cafile": true, "print_host": true, "print_host_webui": true, "printhost_port": true,
		"printhost_ssl_ignore_revoke": true, "printhost_authorization_type": true, "host_type": true,
		"printhost_apikey": true, "printhost_user": true, "printhost_password": true,
	}
	hostSidePrefixes = []string{"printhost_", "print_host"}
)

// isHostSide is bambuddy/process_overrides.py is_host_side: whether key, trimmed and
// lowered, is a host-side key or starts with a host-side prefix. Its callers pass a
// processSubKey, which is ASCII, so Go's lowering is Python's.
func isHostSide(key string) bool {
	lowered := strings.ToLower(strings.TrimSpace(key))
	if hostSideKeys[lowered] {
		return true
	}
	for _, prefix := range hostSidePrefixes {
		if strings.HasPrefix(lowered, prefix) {
			return true
		}
	}
	return false
}

// StripCredentials is core/credentials.py strip_credentials: doc without its credential
// keys, in nested objects and in lists too, with the order and every other value kept.
func StripCredentials(doc jsonv.Object) jsonv.Object {
	out := jsonv.Object{}
	for _, m := range doc {
		if !IsCredential(m.Key) {
			out = append(out, jsonv.Member{Key: m.Key, Value: stripped(m.Value)})
		}
	}
	return out
}

func stripped(v any) any {
	switch v := v.(type) {
	case jsonv.Object:
		return StripCredentials(v)
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = stripped(item)
		}
		return out
	}
	return v
}
