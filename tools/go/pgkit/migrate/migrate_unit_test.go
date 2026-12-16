package migrate

import (
	"testing"
	"testing/fstest"
)

func TestLoad_ValidatesAndSorts(t *testing.T) {
	mfs := fstest.MapFS{
		"20260102T0000Z_b.sql": &fstest.MapFile{Data: []byte("B")},
		"20260101T0000Z_a.sql": &fstest.MapFile{Data: []byte("A")},
	}
	files, err := Load(mfs)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 2 || files[0].ID != "20260101T0000Z_a" || files[1].ID != "20260102T0000Z_b" {
		t.Fatalf("%+v", files)
	}
	if files[0].Checksum != Checksum("A") {
		t.Fatalf("checksum=%s", files[0].Checksum)
	}
}

func TestLoad_BadName(t *testing.T) {
	_, err := Load(fstest.MapFS{"bad.sql": &fstest.MapFile{Data: []byte("x")}})
	if err == nil {
		t.Fatal("expected error")
	}
}

func TestLockKey_Stable(t *testing.T) {
	a := LockKey("my_migrations")
	b := LockKey("my_migrations")
	c := LockKey("other")
	if a != b || a == c || a == 0 {
		t.Fatalf("a=%d b=%d c=%d", a, b, c)
	}
}
