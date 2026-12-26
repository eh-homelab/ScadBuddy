package rotator

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"time"
)

// heldLease is a lease this service holds for a config dir, as its state file keeps it.
// It holds no secret: the login itself is only in .credentials.json and in core.
type heldLease struct {
	Held
	Epoch int `json:"epoch"`
	// Since is when its login went into the config dir.
	Since time.Time `json:"since"`
	// AccountUUID and OrganizationUUID are the login's account and organization (its identity,
	// never its email), to tell the dir's login is still it: a login of another account or
	// organization is never written back over the row (sameLogin).
	AccountUUID      string `json:"account_uuid,omitempty"`
	OrganizationUUID string `json:"organization_uuid,omitempty"`
	// StoredSHA is the SHA-256 of the refresh token core stores for the row, as fleetd last
	// knew it: a shared use's write-back names it (previous_sha256). Never the token.
	StoredSHA string `json:"stored_sha256,omitempty"`
	// Chosen tells that a person chose this login for the machine (#11623), and that no session has met
	// its usage limit since: until one does, fleetd stays on it through the cooldown it was chosen in.
	Chosen bool `json:"chosen,omitempty"`
	// ChosenUntil is when that cooldown ends, as core said at the last adoption, zero before one.
	ChosenUntil time.Time `json:"chosen_until,omitzero"`
}

// refreshSHA is the SHA-256, in hex, of a claudeAiOauth login's refresh token, or "".
func refreshSHA(login []byte) string {
	var o struct {
		RefreshToken string `json:"refreshToken"`
	}
	if json.Unmarshal(login, &o) != nil || o.RefreshToken == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(o.RefreshToken))
	return hex.EncodeToString(sum[:])
}

// dirState is one config dir's state file, <state dir>/<key>.json, mode 0600.
type dirState struct {
	ConfigDir string     `json:"config_dir"`
	Lease     *heldLease `json:"lease,omitempty"`
	// Next is a rotation's successor while the rotation runs, and NextLogin the SHA-256 of
	// its login: at start, the file's login says whether the rotation got to the rename.
	Next      *heldLease `json:"next,omitempty"`
	NextLogin string     `json:"next_login_sha256,omitempty"`
	// LostStoredSHA is the stored_sha256 of the lease or shared use the dir held last, kept when
	// it ended. Claude Code may have refreshed the dir's login since, and then core's stored
	// refresh token is dead: fleetd adopts the row again by this hash and writes the dir's newer
	// login back over it.
	LostStoredSHA string `json:"lost_stored_sha256,omitempty"`
	// AuthHeld are authentication failures of the dir's current login, held until fleetd has
	// fetched the pool's login again; AuthSince is the first one's time. They are kept here so a
	// restart does not drop them.
	AuthHeld  []EventBody `json:"auth_held,omitempty"`
	AuthSince time.Time   `json:"auth_since,omitzero"`
}

// stateKey names a config dir's files: the first 16 hex of the SHA-256 of its path.
func stateKey(configDir string) string {
	sum := sha256.Sum256([]byte(configDir))
	return hex.EncodeToString(sum[:8])
}

func statePath(stateDir, configDir string) string {
	return filepath.Join(stateDir, stateKey(configDir)+".json")
}

// pendingPath is the 0600 file of leases to release for a config dir (spec §6.6 step 3).
func pendingPath(stateDir, configDir string) string {
	return filepath.Join(stateDir, stateKey(configDir)+".pending.json")
}

func loginHash(login []byte) string {
	sum := sha256.Sum256(login)
	return hex.EncodeToString(sum[:])
}

// readJSON reads path into v; a missing file leaves v as it is.
func readJSON(path string, v any) error {
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := json.Unmarshal(b, v); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	return nil
}

// writeJSON writes v to path through a 0600 temp file and a rename.
func writeJSON(path string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	fail := func(err error) error {
		_ = tmp.Close()
		_ = os.Remove(name)
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		return fail(err)
	}
	if _, err := tmp.Write(append(b, '\n')); err != nil {
		return fail(err)
	}
	if err := tmp.Sync(); err != nil {
		return fail(err)
	}
	if err := tmp.Close(); err != nil {
		return fail(err)
	}
	if err := os.Rename(name, path); err != nil {
		_ = os.Remove(name)
		return err
	}
	return nil
}

// writePending writes the leases to release, or removes the file when there are none.
func writePending(path string, pending []Held) error {
	if len(pending) == 0 {
		if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		return nil
	}
	return writeJSON(path, pending)
}
