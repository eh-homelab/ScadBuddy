package settingscatalogue

import (
	"bytes"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// dockerfile is the repo root's Dockerfile, whose BAMBU_STUDIO_VERSION pins the slicer.
const dockerfile = "../../../../../Dockerfile"

func pinnedVersion(t *testing.T) string {
	t.Helper()
	text, err := os.ReadFile(dockerfile)
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^ARG BAMBU_STUDIO_VERSION=(\S+)$`).FindSubmatch(text)
	if m == nil {
		t.Fatal("the Dockerfile has no ARG BAMBU_STUDIO_VERSION=")
	}
	return string(m[1])
}

func sources(t *testing.T, version string) Sources {
	t.Helper()
	dir := filepath.Join("testdata", "bambu-studio", "v"+version)
	read := func(name string) string {
		text, err := os.ReadFile(filepath.Join(dir, filepath.Base(name)))
		if err != nil {
			t.Fatalf("%v: the source at the pinned tag is not in testdata (tools/go/CLAUDE.md, \"The settings catalogue\")", err)
		}
		return string(text)
	}
	return Sources{Version: version, PrintConfig: read(SourceFiles[0]), PrintHeader: read(SourceFiles[1]),
		Tab: read(SourceFiles[2]), Preset: read(SourceFiles[3])}
}

// The committed JSON is what the source at the pinned tag gives. With
// SCADBUDDY_UPDATE_SETTINGS_CATALOGUE=1 the test writes it instead.
func TestCatalogueIsGeneratedFromThePinnedSource(t *testing.T) {
	c, err := Generate(sources(t, pinnedVersion(t)))
	if err != nil {
		t.Fatal(err)
	}
	got, err := c.Encode()
	if err != nil {
		t.Fatal(err)
	}
	if os.Getenv("SCADBUDDY_UPDATE_SETTINGS_CATALOGUE") == "1" {
		if err := os.WriteFile("settings-catalogue.json", got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	if !bytes.Equal(got, embedded) {
		t.Fatal("settings-catalogue.json is not what the source at the pinned tag gives: regenerate it " +
			"(SCADBUDDY_UPDATE_SETTINGS_CATALOGUE=1 go test ./internal/settingscatalogue/)")
	}
}

func TestCatalogueIsOfThePinnedVersion(t *testing.T) {
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if want := pinnedVersion(t); c.Version != want {
		t.Fatalf("settings-catalogue.json is of Bambu Studio %s, the Dockerfile pins %s: refresh testdata and "+
			"regenerate (tools/go/CLAUDE.md, \"The settings catalogue\")", c.Version, want)
	}
	if c.Source != SourceURL(c.Version) {
		t.Fatalf("source %q", c.Source)
	}
}

// testdata holds the pinned version's source only, so an old tag's files do not stay behind.
func TestTestdataHoldsOnlyThePinnedSource(t *testing.T) {
	entries, err := os.ReadDir(filepath.Join("testdata", "bambu-studio"))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if want := []string{"v" + pinnedVersion(t)}; !slices.Equal(names, want) {
		t.Fatalf("testdata/bambu-studio holds %v, want %v", names, want)
	}
}

// printOptionCounts is the size of s_Preset_print_options at each Bambu Studio version the
// Dockerfile has pinned, counted by hand from that tag's Preset.cpp.
var printOptionCounts = map[string]int{
	"02.09.02.62": 311,
	"02.09.02.65": 311,
}

func TestProcessKeysAreThePresetsPrintOptions(t *testing.T) {
	src := sources(t, pinnedVersion(t))
	list, err := initializer(stripComments(src.Preset), regexp.MustCompile(`static\s+std::vector<std::string>\s+s_Preset_print_options\s*\{`))
	if err != nil {
		t.Fatal(err)
	}
	if list, err = preprocess(list); err != nil {
		t.Fatal(err)
	}
	want, err := literals(list)
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(want)
	want = slices.Compact(want)
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, s := range c.Search("", "", ScopeProcess) {
		got = append(got, s.Key)
	}
	slices.Sort(got)
	if !slices.Equal(got, want) {
		t.Fatalf("the process keys (%d) are not s_Preset_print_options (%d)", len(got), len(want))
	}
	// The list's size at each pinned version, counted apart from the generator (its literals
	// less the HAS_PRESSURE_EQUALIZER block and a commented-out one), so a parse that drops keys
	// from both sides fails here too. A version with no count fails, so a bump counts again.
	counted, ok := printOptionCounts[src.Version]
	if !ok {
		t.Fatalf("no count of s_Preset_print_options for Bambu Studio %s: count it in Preset.cpp "+
			"and add it to printOptionCounts", src.Version)
	}
	if len(want) != counted {
		t.Fatalf("s_Preset_print_options read as %d keys, not %d", len(want), counted)
	}
}

func TestStripCommentsKeepsLiterals(t *testing.T) {
	got := stripComments("a // x\n\"b // c\" /* d\n e */ 'f' R\"(g // h)\"")
	want := "a     \n\"b // c\"     \n      'f' R\"(g // h)\""
	if got != want {
		t.Fatalf("got %q", got)
	}
}

func TestPreprocess(t *testing.T) {
	got, err := preprocess("a\n#if 0\nb\n#else\nc\n#endif\n#ifdef X\nd\n#endif\n#if 1\ne\n#endif")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Fields(got)[0] != "a" || strings.Join(strings.Fields(got), "") != "ace" {
		t.Fatalf("got %q", got)
	}
	if _, err := preprocess("#if defined(X)\n#endif"); err == nil {
		t.Fatal("an #if the generator cannot read must fail")
	}
}

func TestStringExpr(t *testing.T) {
	for in, want := range map[string]string{
		`L("a" "b")`:    "ab",
		`"°C"`:          "°C",
		`L("x\n\"y\"")`: "x\n\"y\"",
		`u8"℃"`:         "℃",
		`L("a") + "b"`:  "ab",
		`_L("tab\tx")`:  "tab\tx",
	} {
		got, ok := stringExpr(in)
		if !ok || got != want {
			t.Errorf("%s: got %q, %v", in, got, ok)
		}
	}
	if _, ok := stringExpr(`it_opt->second.label`); ok {
		t.Error("a copy is not a string expression")
	}
}

// A definition in a loop takes the branch its key's condition picks.
func TestLoopDefinitions(t *testing.T) {
	file := `const std::vector<std::string> overrides = { "filament_a", "filament_a2" };
void PrintConfigDef::init_fff_params()
{
    const int max_temp = 360;
    def = this->add("a", coFloats);
    def->label = L("A");
    def->sidetext = L("mm");
    def->max = max_temp;
    def = this->add("a2", coFloats);
    def->label = L("A2");
    for (auto& opt_key : overrides) {
        const std::string filament_prefix = "filament_";
        std::string extruder_raw_key = opt_key.substr(opt_key.find(filament_prefix) + filament_prefix.length());
        auto it_opt = options.find(extruder_raw_key);
        def = this->add_nullable(opt_key, it_opt->second.type);
        def->label = it_opt->second.label;
        def->sidetext = it_opt->second.sidetext;
        def->max = it_opt->second.max;
        if (opt_key == "filament_a" || opt_key == "x")
            def->mode = comSimple;
        else
            def->mode = comAdvanced;
        if (opt_key == "filament_a2") {
            def->label = L("B");
        }
        switch (def->type) {
        case coFloats: def->set_default_value(nullptr); break;
        }
    }
}`
	body, err := functionBody(file, "void PrintConfigDef::init_fff_params()")
	if err != nil {
		t.Fatal(err)
	}
	d := &definitions{byKey: map[string]*Setting{}, aliases: map[string]string{}, consts: map[string]float64{}}
	if err := d.read(body, file); err != nil {
		t.Fatal(err)
	}
	a, b := d.byKey["filament_a"], d.byKey["filament_a2"]
	if a == nil || b == nil {
		t.Fatalf("got %v", d.byKey)
	}
	if a.Label != "A" || a.Mode != "simple" || a.Type != "floats" || deref(a.Unit) != "mm" || a.Max == nil || *a.Max != 360 {
		t.Errorf("filament_a: %+v", *a)
	}
	if b.Label != "B" || b.Mode != "advanced" || b.Unit != nil {
		t.Errorf("filament_a2: %+v", *b)
	}
}
