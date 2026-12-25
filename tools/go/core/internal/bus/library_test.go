package bus_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
)

// Each kind core publishes is in the event library (backend/scadbuddy/core/event_library.py),
// so the library says what it means: a call of Publish or PublishIn names its kind with a
// string, a constant of its package, or a constant prefix and a variable end ("device."+k).
func TestEveryPublishedKindIsInTheLibrary(t *testing.T) {
	library := bus.ReadVectors(t, bus.VectorsFile).Library
	if len(library) == 0 {
		t.Fatal("the vectors hold no library")
	}
	found := 0
	for dir, files := range packages(t, "../..") {
		consts := constants(files)
		for _, file := range files {
			ast.Inspect(file, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok || !publishes(call) {
					return true
				}
				found++
				kind, whole := kindOf(call.Args[2], consts)
				known := slices.Contains(library, kind)
				if !whole {
					known = kind != "" && slices.ContainsFunc(library, func(k string) bool { return strings.HasPrefix(k, kind) })
				}
				if !known {
					t.Errorf("%s publishes %q, which core/event_library.py does not describe", dir, kind)
				}
				return true
			})
		}
	}
	if found == 0 {
		t.Fatal("found no call of bus.Publish")
	}
}

// packages are core's packages' files under root, less their tests, by directory.
func packages(t *testing.T, root string) map[string][]*ast.File {
	t.Helper()
	out := map[string][]*ast.File{}
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.SkipObjectResolution)
		out[filepath.Dir(path)] = append(out[filepath.Dir(path)], file)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// constants are the files' package-level string constants and variables, by name.
func constants(files []*ast.File) map[string]string {
	out := map[string]string{}
	for _, file := range files {
		for _, decl := range file.Decls {
			gen, ok := decl.(*ast.GenDecl)
			if !ok {
				continue
			}
			for _, spec := range gen.Specs {
				value, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for i, name := range value.Names {
					if i < len(value.Values) {
						if text, ok := text(value.Values[i]); ok {
							out[name.Name] = text
						}
					}
				}
			}
		}
	}
	return out
}

func publishes(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || (sel.Sel.Name != "Publish" && sel.Sel.Name != "PublishIn") || len(call.Args) < 3 {
		return false
	}
	pkg, ok := sel.X.(*ast.Ident)
	return ok && pkg.Name == "bus"
}

func text(e ast.Expr) (string, bool) {
	lit, ok := e.(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return "", false
	}
	s, err := strconv.Unquote(lit.Value)
	return s, err == nil
}

// kindOf is the kind an argument names, and whether that is all of it.
func kindOf(e ast.Expr, consts map[string]string) (string, bool) {
	switch e := e.(type) {
	case *ast.BasicLit:
		return text(e)
	case *ast.Ident:
		kind, ok := consts[e.Name]
		return kind, ok
	case *ast.BinaryExpr:
		kind, _ := kindOf(e.X, consts)
		return kind, false
	}
	return "", false
}
