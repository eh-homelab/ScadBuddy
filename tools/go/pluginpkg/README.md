# pluginpkg

Claude Code plugin packages, read and vetted as ScadBuddy's agent does.

This module is `github.com/eh-homelab/ScadBuddy/tools/go/pluginpkg`. Other Go modules
import it. It depends on the Go standard library alone, and it imports nothing else from
this repository. It reads files only: it does not fetch, unpack, install or store a
package.

The TypeScript code it follows:

- `agent/src/plugins/packages/hash.ts`: the file list and the content hash.
- `agent/src/plugins/packages/unpack.ts`: `entryPath` and `pluginRoot`.
- `agent/src/harness/plugins.ts` `pluginProblems` and `agent/src/plugins/packages/vet.ts`
  `vetPackage`: the safety checks.
- `vet.ts` `frontmatter`, `skillDirs`, `markdownFiles` and `itemsOf`: the frontmatter
  reader and the package's items.

## Files and the content hash

```go
files, err := pluginpkg.ReadFiles(dir)        // sorted as JavaScript sorts (UTF-16)
hash, files, err := pluginpkg.ContentHash(dir) // "sha256:<hex>", hash.ts hashTree
```

`ReadFiles` takes regular files and directories. It refuses a symbolic link, any other
entry, and a package over `MaxFiles`, `MaxFileBytes` or `MaxTotalBytes` with a
`*ContentError` whose message is hash.ts's. It also refuses a path that is not UTF-8,
a refusal of its own that hash.ts does not make. `HashFiles` and `CanonicalFileList` hash a
list that you already have. `DiffFiles` compares two lists.

## Vet

```go
res, err := pluginpkg.Vet(dir, pluginpkg.Options{})   // every check on
for _, f := range res.Findings {
	fmt.Println(f.Check, f.Path, f.Line, f.Message, f.Fatal)
}
```

Each `Finding` has a `CheckID`, the file, the line when it is known (Markdown), and the
TypeScript problem text. `Fatal` marks a finding that no admin approval allows in
ScadBuddy. `Result.Endpoints` lists the URLs that the package declares, and
`Result.BuiltinTools` lists the Claude Code built-ins that it names.

Each check has a switch. The zero `Checks`, and `DefaultChecks()`, has every check on.
To switch a check off, name it:

```go
opts := pluginpkg.Options{Checks: pluginpkg.DefaultChecks().Off(pluginpkg.CheckReservedName)}
```

A check that is off reports nothing. `AllChecks()` lists the ids in the order that Vet
runs them. An id that Vet does not know switches nothing off.

Vet also reports a symbolic link, a special file and a file over `MaxFileBytes`
(`CheckSymlink`, `CheckSpecialFile`, `CheckFileTooLarge`, with hash.ts's words;
ScadBuddy refuses them at install). ReadFiles, Vet and ReadPackage read a regular file
within the cap and nothing else. They decide on the open handle, not on the name: on
unix the open does not block and does not follow a link (`O_NONBLOCK|O_NOFOLLOW`), and
Fstat of the handle refuses the rest, so a FIFO cannot block them. Vet resolves symbolic links before
each containment check, so a declared file that a link takes outside the root is
`CheckOutsidePlugin`, and Vet does not read it.

## Reading a package

```go
pkg, err := pluginpkg.ReadPackage(dir, "")
// pkg.Name, pkg.Version, pkg.Description, pkg.Skills, pkg.Commands, pkg.Agents,
// pkg.Hooks, pkg.MCPServers
```

`ParseFrontmatter` reads one Markdown file's frontmatter.

## Parity

`test-fixtures/plugin-package/` holds the evidence:

- `hash/` is a package tree, and `content-hash.txt` is its hash. This module's tests,
  `agent/test/pluginPackageParity.test.ts` and
  `backend/tests/hosted_plugins/test_hash_vectors.py` all hash the tree and expect that
  value.
- `vet-vectors.json` holds what `vetPackage` and `frontmatter` answer for each case. The
  agent test writes it (`UPDATE_PLUGIN_PACKAGE_VECTORS=1`), and this module's tests check
  their answers against each case.

The frontmatter reader is not a YAML library. It reads the forms that a frontmatter
block uses, and it refuses a form that it cannot read. For invalid YAML, the text after
"frontmatter is not valid YAML: " can differ from the `yaml` package's text in a case
that the vectors do not hold.

## License

Apache-2.0, same as ScadBuddy (see the repository `LICENSE`).
