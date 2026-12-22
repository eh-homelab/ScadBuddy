package observability

import (
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/credshape"
)

// MaxValueRunes is the longest string value or log line answered; a longer one is cut.
const MaxValueRunes = 2000

// Redacted stands in for a secret.
const Redacted = "[redacted]"

// secretWords are the words of an attribute key whose value is never answered.
var secretWords = map[string]bool{
	"authorization": true, "cookie": true, "token": true, "secret": true, "password": true,
	"passwd": true, "apikey": true, "credential": true, "credentials": true, "signature": true,
}

// secretPairs are the two-word runs of an attribute key whose value is never answered.
var secretPairs = map[[2]string]bool{
	{"api", "key"}: true, {"access", "key"}: true, {"access", "code"}: true, {"private", "key"}: true,
}

// SecretKey says whether an attribute key names a secret: one of its words, split at every
// character that is not a letter or digit, is in secretWords, or two in a row are in secretPairs.
func SecretKey(key string) bool {
	words := strings.FieldsFunc(strings.ToLower(key), func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9')
	})
	for i, w := range words {
		if secretWords[w] || i > 0 && secretPairs[[2]string{words[i-1], w}] {
			return true
		}
	}
	return false
}

type rule struct {
	re   *regexp.Regexp
	with string
}

// secretValue is a value named by a key that holds a secret word, with any prefix or suffix
// (db_password, x-api-key, set-cookie), as key=value, "key": "value" (its quotes escaped or
// not) or a header line; an auth scheme before the value (Authorization: Bearer …) is kept.
var secretValue = regexp.MustCompile(`(?i)(\b[A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|` +
	`access[_-]?(?:key|code)|authorization|cookie|credential|signature|private[_-]?key)[A-Za-z0-9_.-]*` +
	`(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?(?:(?:bearer|basic|token)\s+)?)([^\s"'\\&,;(){}\[\]<>]+)`)

// tokenCount is a key that counts tokens (input_tokens, max_tokens, token_count): its number
// is not a secret.
var tokenCount = regexp.MustCompile(`(?i)tokens|token_count`)

var digits = regexp.MustCompile(`^[0-9]+$`)

// rules are applied after secretValue, in order. Each keeps what names the secret and replaces
// only its value. credshape's shapes (provider keys by their prefixes) are applied after them.
var rules = []rule{
	{regexp.MustCompile(`(?i)\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}`), "$1 " + Redacted},
	{regexp.MustCompile(`\b(sb(?:svc|pat|mcp|dev)_)[A-Za-z0-9_.-]+`), "${1}" + Redacted},
	{regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]+`), "sk-ant-" + Redacted},
	{regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*`), Redacted},
	{regexp.MustCompile(`(__Host-scadbuddy_[a-z_]+=)[^;\s"',]+`), "${1}" + Redacted},
	// Any userinfo of a URL: user:password, :password, or a token alone.
	{regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://)[^/\s@]+@`), "${1}" + Redacted + "@"},
	{regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}`), "[email]"},
}

// Redact replaces the secrets and email addresses in s, then cuts it to MaxValueRunes.
func Redact(s string) string { return cut(redact(s)) }

// redact replaces the secrets and email addresses in s, and cuts nothing.
func redact(s string) string {
	s = secretValue.ReplaceAllStringFunc(s, func(m string) string {
		sub := secretValue.FindStringSubmatch(m)
		if digits.MatchString(sub[2]) && tokenCount.MatchString(sub[1]) {
			return m
		}
		return sub[1] + Redacted
	})
	for _, r := range rules {
		s = r.re.ReplaceAllString(s, r.with)
	}
	return credshape.Redact(s)
}

func cut(s string) string {
	n := utf8.RuneCountInString(s)
	if n <= MaxValueRunes {
		return s
	}
	runes := []rune(s)
	return string(runes[:MaxValueRunes]) + "…[" + strconv.Itoa(n-MaxValueRunes) + " more characters]"
}
