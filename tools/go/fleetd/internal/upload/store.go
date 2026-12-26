package upload

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/ncruces/go-sqlite3"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
)

// store is the queue's SQLite database, Options.QueueFile (#11769), in WAL mode: files has a row for each
// queued file, and copies the bytes of those that have a copy (copy.go). Its driver is in pure Go, as
// fleetd is built without cgo.
type store struct{ db *sqlite3.Conn }

const (
	// storeVersion is the tables' version, in the database's user_version.
	storeVersion = 1
	// storeBusy is how long a statement waits for another process that reads the database.
	storeBusy = 5 * time.Second

	// auto_vacuum gives a dropped copy's space back. synchronous=normal has no fsync per commit: a power
	// cut can lose the last ones, which the next scan finds again, and damages nothing. secure_delete
	// writes zeros over a dropped copy.
	storePragmas = `PRAGMA auto_vacuum=full; PRAGMA secure_delete=on; PRAGMA journal_mode=wal; PRAGMA synchronous=normal; PRAGMA journal_size_limit=4194304;`
	storeTables  = `BEGIN IMMEDIATE;
CREATE TABLE files (session TEXT, path TEXT, since INTEGER NOT NULL, PRIMARY KEY (session, path)) WITHOUT ROWID;
CREATE TABLE copies (session TEXT, path TEXT, file TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY (session, path));
PRAGMA user_version=%d;
COMMIT;`
	// storeFlags came after storeVersion 1, which a fleetd without it reads as well.
	storeFlags = `CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID`
)

// errVersion is a database of another storeVersion.
var errVersion = errors.New("its tables are not of this version")

// damaged is whether err says that the database cannot be used as it is, rather than that the disk is
// full, another process has it or a statement failed.
func damaged(err error) bool {
	return errors.Is(err, sqlite3.CORRUPT) || errors.Is(err, sqlite3.NOTADB) || errors.Is(err, errVersion)
}

// storeFiles are the database's files: itself, its WAL and the WAL's index.
func storeFiles(path string) []string { return []string{path, path + "-wal", path + "-shm"} }

// openStore opens the database at path, and makes it when there is none. SQLite makes a file that is not
// there with the umask's mode, so each is made here first, the user's own only. It takes the WAL it finds
// only for a database with tables: a new one gets them, and is opened again.
func openStore(path string) (_ *store, err error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	for _, name := range storeFiles(path) {
		f, err := os.OpenFile(name, os.O_RDWR|os.O_CREATE, 0o600)
		if err != nil {
			return nil, err
		}
		if err := errors.Join(f.Chmod(0o600), f.Close()); err != nil {
			return nil, err
		}
	}
	db, err := sqlite3.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			_ = db.Close()
		}
	}()
	if err := db.BusyTimeout(storeBusy); err != nil {
		return nil, err
	}
	if err := db.Exec(storePragmas); err != nil {
		return nil, err
	}
	s := &store{db}
	version := 0
	if err := s.each("PRAGMA user_version", func(r *sqlite3.Stmt) error { version = r.ColumnInt(0); return nil }); err != nil {
		return nil, err
	}
	switch version {
	case storeVersion:
	case 0:
		if err := db.Exec(fmt.Sprintf(storeTables, storeVersion)); err != nil {
			return nil, err
		}
		if err := db.Close(); err != nil {
			return nil, err
		}
		return openStore(path)
	default:
		return nil, fmt.Errorf("version %d: %w", version, errVersion)
	}
	if err := db.Exec(storeFlags); err != nil {
		return nil, err
	}
	return s, nil
}

// removeStore removes the database at path.
func removeStore(path string) error {
	for _, name := range storeFiles(path) {
		if err := os.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	return nil
}

func (s *store) close() error { return s.db.Close() }

// each runs a query, with its text arguments, and calls row for each row.
func (s *store) each(sql string, row func(*sqlite3.Stmt) error, args ...string) error {
	q, _, err := s.db.Prepare(sql)
	if err != nil {
		return err
	}
	defer q.Close()
	for i, arg := range args {
		if err := q.BindText(i+1, arg); err != nil {
			return err
		}
	}
	for q.Step() {
		if err := row(q); err != nil {
			return err
		}
	}
	return q.Err()
}

// load is each queued file's first time, and each copy's file, by key.
func (s *store) load() (_ map[string]int64, _ map[string]discover.File, err error) {
	defer func() {
		if errors.Is(err, sqlite3.ERROR) { // a table or a column is missing
			err = errors.Join(errVersion, err)
		}
	}()
	queue, copies := map[string]int64{}, map[string]discover.File{}
	err = s.each("SELECT session, path, since FROM files", func(r *sqlite3.Stmt) error {
		queue[key(r.ColumnText(0), r.ColumnText(1))] = r.ColumnInt64(2)
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	err = s.each("SELECT session, path, file FROM copies", func(r *sqlite3.Stmt) error {
		var f discover.File
		if err := json.Unmarshal(r.ColumnRawText(2), &f); err != nil {
			return errors.Join(sqlite3.CORRUPT, err)
		}
		f.ModTime = time.Unix(0, f.ModTime.UnixNano()) // as a stat gives it, so two stamps compare with ==
		copies[key(r.ColumnText(0), r.ColumnText(1))] = f
		return nil
	})
	return queue, copies, err
}

// uploadsOn is whether core's setting was on when an earlier run last read it (setUploadsOn).
func (s *store) uploadsOn() (on bool, err error) {
	err = s.each("SELECT value FROM flags WHERE name = 'uploads_on'", func(r *sqlite3.Stmt) error { on = r.ColumnBool(0); return nil })
	return on, err
}

func (s *store) setUploadsOn(on bool) error {
	return s.db.Exec(fmt.Sprintf("INSERT INTO flags VALUES ('uploads_on', %t) ON CONFLICT DO UPDATE SET value = %t", on, on))
}

// checkpoint moves the WAL into the database and empties it, so no dropped copy is left there.
func (s *store) checkpoint() error { return s.db.Exec("PRAGMA wal_checkpoint(TRUNCATE)") }

// write makes the rows of keys what queue has, in one transaction, and drops the copies of those not in
// copies.
func (s *store) write(keys map[string]bool, queue map[string]int64, copies map[string]discover.File) (err error) {
	tx, err := s.db.BeginImmediate()
	if err != nil {
		return err
	}
	defer tx.End(&err)
	run, done, err := s.prepare("INSERT INTO files VALUES (?1, ?2, ?3) ON CONFLICT DO UPDATE SET since = ?3",
		"DELETE FROM files WHERE session = ?1 AND path = ?2", "DELETE FROM copies WHERE session = ?1 AND path = ?2")
	if err != nil {
		return err
	}
	defer done()
	for k := range keys {
		if since, queued := queue[k]; queued {
			err = run(0, k, func(q *sqlite3.Stmt) error { return q.BindInt64(3, since) })
		} else {
			err = run(1, k, nil)
		}
		if err != nil {
			return err
		}
		if _, kept := copies[k]; !kept {
			if err = run(2, k, nil); err != nil {
				return err
			}
		}
	}
	return nil
}

// fileCopy is one file with its bytes.
type fileCopy struct {
	file discover.File
	body []byte
}

// keep writes copies, by key, in one transaction, over the ones they have.
func (s *store) keep(batch map[string]fileCopy) (err error) {
	tx, err := s.db.BeginImmediate()
	if err != nil {
		return err
	}
	defer tx.End(&err)
	run, done, err := s.prepare("INSERT INTO copies VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO UPDATE SET file = ?3, body = ?4")
	if err != nil {
		return err
	}
	defer done()
	for k, c := range batch {
		b, jerr := json.Marshal(c.file)
		if jerr != nil {
			return jerr
		}
		if err = run(0, k, func(q *sqlite3.Stmt) error {
			return errors.Join(q.BindText(3, string(b)), q.BindBlob(4, c.body))
		}); err != nil {
			return err
		}
	}
	return nil
}

// body is the bytes of the copy of k.
func (s *store) body(k string) ([]byte, error) {
	var out []byte
	session, path, _ := strings.Cut(k, "\x00")
	err := s.each("SELECT body FROM copies WHERE session = ?1 AND path = ?2", func(r *sqlite3.Stmt) error {
		out = r.ColumnBlob(0, nil)
		return nil
	}, session, path)
	return out, err
}

// prepare is a run of the i-th statement for a key, with bind for its other arguments, and what closes
// the statements.
func (s *store) prepare(sql ...string) (run func(i int, k string, bind func(*sqlite3.Stmt) error) error, done func(), err error) {
	var all []*sqlite3.Stmt
	done = func() {
		for _, q := range all {
			_ = q.Close()
		}
	}
	for _, one := range sql {
		q, _, err := s.db.Prepare(one)
		if err != nil {
			done()
			return nil, nil, err
		}
		all = append(all, q)
	}
	return func(i int, k string, bind func(*sqlite3.Stmt) error) error {
		session, path, _ := strings.Cut(k, "\x00")
		err := errors.Join(all[i].BindText(1, session), all[i].BindText(2, path))
		if err == nil && bind != nil {
			err = bind(all[i])
		}
		if err != nil {
			return err
		}
		return all[i].Exec()
	}, done, nil
}
