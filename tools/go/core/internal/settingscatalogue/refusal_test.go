package settingscatalogue

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// small is a Bambu Studio of a few options, in each form the generator reads.
func small() Sources {
	return Sources{
		Version: "1.2.3",
		PrintConfig: `
void PrintConfigDef::init_common_params()
{
    def = this->add("layer_height", coFloat);
    def->label = L("Layer height");
    def->sidetext = L("mm");
    def->min = 0.05;
    def->mode = comSimple;
}
const std::vector<std::string> overrides = { "filament_wipe" };
void PrintConfigDef::init_fff_params()
{
    const int max_loops = 1000;
    def = this->add("wall_loops", coInt);
    def->full_label = L("Wall loops");
    def->max = max_loops;
    def->min = -max_loops;
    auto first = def = this->add("top_pattern", coEnum);
    def->label = L("Top");
    def->enum_values.push_back("grid");
    def->enum_values.emplace_back("line");
    def->enum_labels = { L("Grid") };
    def->enum_labels.emplace_back(L("Line"));
    def->mode = comDevelop;
    def = this->add("bottom_pattern", coEnum);
    def->label = L("Bottom");
    append(def->enum_values, first->enum_values);
    def->enum_labels = first->enum_labels;
    def->mode = first->mode;
    def = this->add("wipe", coBools);
    def->label = L("Wipe");
    std::vector<AxisDefault> axes { { "x", 1 }, { "y", 2 } };
    for (const AxisDefault &axis : axes) {
        std::string axis_upper = boost::to_upper_copy<std::string>(axis.name);
        def = this->add("machine_max_speed_" + axis.name, coFloats);
        def->label = (boost::format(L("Maximum speed %1%")) % axis_upper).str();
    }
    for (auto& opt_key : overrides) {
        const std::string filament_prefix = "filament_";
        std::string extruder_raw_key = opt_key.substr(opt_key.find(filament_prefix) + filament_prefix.length());
        auto it_opt = options.find(extruder_raw_key);
        def = this->add_nullable(opt_key, it_opt->second.type);
        def->label = it_opt->second.label;
        if (opt_key == "filament_wipe")
            def->mode = comAdvanced;
    }
}
m_extruder_option_keys = { "wipe" };`,
		PrintHeader: `
PRINT_CONFIG_CLASS_DEFINE(
    PrintObjectConfig,
    ((ConfigOptionFloat, layer_height))
)
PRINT_CONFIG_CLASS_DERIVED_DEFINE(
    PrintRegionConfig,
    ((ConfigOptionInt, wall_loops))
)`,
		Tab: `
void TabPrint::build()
{
    auto page = add_options_page(L("Quality"), "icon");
        auto optgroup = page->new_optgroup(L("Layers"), L"icon");
        optgroup->append_single_option_line("layer_height", "quality/layer-height");
        optgroup->append_single_option_line("wall_loops");
        Line line = { L("Patterns"), "" };
        line.label_path = "strength/patterns";
        line.append_option(optgroup->get_option("top_pattern"));
        optgroup->append_line(line);
}`,
		Preset: `
static std::vector<std::string> s_Preset_print_options { "layer_height", "wall_loops", "top_pattern", "bottom_pattern" };
static std::vector<std::string> s_Preset_filament_options { "filament_wipe" };
static std::vector<std::string> s_Preset_printer_options { "machine_max_speed_x" };
static std::vector<std::string> s_Preset_machine_limits_options { "machine_max_speed_y" };`,
	}
}

func TestEachFormIsRead(t *testing.T) {
	c, err := Generate(small())
	if err != nil {
		t.Fatal(err)
	}
	line := func(s Setting) string {
		number := func(v *float64) string {
			if v == nil {
				return "-"
			}
			return fmt.Sprint(*v)
		}
		return fmt.Sprintf("%s|%s|%s|%s|%s..%s|%v %v|%s|%s/%s %s", s.Key, s.Label, s.Type, deref(s.Unit), number(s.Min),
			number(s.Max), s.EnumValues, s.EnumLabels, s.Mode, deref(s.Page), deref(s.Group), deref(s.Wiki)) + "|" + deref(s.Scope)
	}
	var got []string
	for _, s := range c.Settings {
		got = append(got, line(s))
	}
	want := []string{
		"bottom_pattern|Bottom|enum||-..-|[grid line] [Grid Line]|develop|/ |print",
		"filament_wipe|Wipe|bools||-..-|[] []|advanced|/ |filament",
		"layer_height|Layer height|float|mm|0.05..-|[] []|simple|Quality/Layers quality/layer-height|object",
		"machine_max_speed_x|Maximum speed X|floats||-..-|[] []|simple|/ |machine",
		"machine_max_speed_y|Maximum speed Y|floats||-..-|[] []|simple|/ |machine",
		"top_pattern|Top|enum||-..-|[grid line] [Grid Line]|develop|Quality/Layers strength/patterns|print",
		"wall_loops|Wall loops|int||-1000..1000|[] []|simple|Quality/Layers |region",
		"wipe|Wipe|bools||-..-|[] []|simple|/ |machine",
	}
	if !slices.Equal(got, want) {
		t.Errorf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

// A form the generator cannot read stops it, and the error names what it could not read: a
// catalogue that dropped a field or an option would pass for a whole one.
func TestAFormTheGeneratorCannotReadStopsIt(t *testing.T) {
	config := func(s *Sources) *string { return &s.PrintConfig }
	header := func(s *Sources) *string { return &s.PrintHeader }
	tab := func(s *Sources) *string { return &s.Tab }
	preset := func(s *Sources) *string { return &s.Preset }
	for _, c := range []struct {
		file     func(*Sources) *string
		old, now string
		says     string
	}{
		{config, "void PrintConfigDef::init_fff_params()", "void PrintConfigDef::init_other()", "init_fff_params"},
		{config, "def->sidetext = L(\"mm\");", "\n#if BBL\ndef->min = 1;\n#endif\n", "#if BBL"},
		{config, "def->sidetext = L(\"mm\");", "\n#if 0\ndef->min = 1;\n", "no #endif"},
		{config, "def->sidetext = L(\"mm\");", "\n#endif\n", "no #if"},
		{config, "def->sidetext = L(\"mm\");", "\n#else\n", "no #if"},
		{config, `L("Layer height")`, "height_label", "option layer_height: a label"},
		{config, `L("mm")`, "unit()", "option layer_height: a sidetext"},
		{config, "0.05", "min_height", "option layer_height: min"},
		{config, "-max_loops", "-other", "option wall_loops: min"},
		{config, "comSimple", "comExpert", "option layer_height: a mode"},
		{config, "coFloat)", "type_of(x))", "option layer_height: a type"},
		{config, "coFloat)", "coFloat, true)", "an add the generator cannot read"},
		{config, `this->add("wall_loops"`, "this->add(loops_key", "loops_key"},
		{config, `push_back("grid")`, "push_back(name)", "option top_pattern: a enum_values item"},
		{config, `emplace_back("line")`, "emplace_back(name)", "option top_pattern: a enum_values item"},
		{config, `enum_values.emplace_back("line")`, `enum_values.insert(at, "line")`, "option top_pattern: a statement"},
		{config, "def->min = 0.05", "def->min += 0.05", "option layer_height: a statement"},
		{config, `{ L("Grid") }`, `{ L("Grid"), other }`, "option top_pattern: an enum_labels"},
		{config, `{ L("Grid") }`, `labels()`, "option top_pattern: an enum_labels"},
		{config, "first->enum_values", "second->enum_values", "second->enum_values"},
		{config, "first->mode", "second->mode", "second->mode"},
		{config, `def->label = L("Wipe");`, `def->label = it_opt->second.label;`, "option wipe: label copies it_opt"},
		{config, `"x", 1`, `name, 1`, "an axis entry"},
		{config, `axis.name, coFloats`, `axis.id, coFloats`, "a key"},
		{config, "std::string axis_upper", "std::string_view axis_upper", "no upper-case axis"},
		{config, "% axis_upper", "% axis_lower", "option machine_max_speed_x: a label"},
		{config, `filament_prefix = "filament_"`, `filament_prefix = prefix()`, "no filament_prefix"},
		{config, "options.find(extruder_raw_key)", "options.find(opt_key)", "the loop over overrides"},
		{config, `overrides = { "filament_wipe" }`, `overrides = { "filament_retract" }`, "retract"},
		{config, `overrides = { "filament_wipe" }`, `overrides = { wipe_key }`, "overrides: a list item"},
		{config, `if (opt_key == "filament_wipe")`, `if (nullable)`, "a condition"},
		{config, "m_extruder_option_keys", "m_other", "m_extruder_option_keys"},
		{header, "    PrintObjectConfig,", "    ObjectConfig,", "no class PrintObjectConfig"},
		{header, "((ConfigOptionInt, wall_loops))", "", "class PrintRegionConfig has no options"},
		{tab, "void TabPrint::build()", "void TabPrint::make()", "TabPrint::build"},
		{tab, `L("Quality")`, `L(title)`, "not a string literal"},
		{tab, `label_path = "strength/patterns"`, "label_path = path", "label_path"},
		{tab, `"quality/layer-height"`, "wiki(x)", "layer_height: a wiki path"},
		{tab, `line("wall_loops")`, `line("wall_loop")`, "the tab adds wall_loop,"},
		{preset, `{ "filament_wipe" }`, `{ "filament_wipe", "filament_gone" }`, "filament_gone"},
		{preset, `"bottom_pattern"`, "bottom", "s_Preset_print_options: a list item"},
		{preset, "s_Preset_machine_limits_options", "s_Preset_limits", "s_Preset_machine_limits_options"},
	} {
		src := small()
		text := c.file(&src)
		if !strings.Contains(*text, c.old) {
			t.Fatalf("the sources hold no %q", c.old)
		}
		*text = strings.Replace(*text, c.old, c.now, 1)
		got, err := Generate(src)
		if err == nil || !strings.Contains(err.Error(), c.says) {
			t.Errorf("%q in place of %q: %v, want an error that says %q", c.now, c.old, err, c.says)
		}
		if got.Settings != nil {
			t.Errorf("%q in place of %q still gives a catalogue", c.now, c.old)
		}
	}
}

// An enum with no choices is one whose list the generator passed over.
func TestEveryEnumHasItsChoices(t *testing.T) {
	for _, s := range catalogue(t).Settings {
		if s.Type != "enum" && s.Type != "enums" {
			continue
		}
		if len(s.EnumValues) == 0 {
			t.Errorf("%s has no choices", s.Key)
		}
		if len(s.EnumLabels) != 0 && len(s.EnumLabels) != len(s.EnumValues) {
			t.Errorf("%s has %d choices and %d labels", s.Key, len(s.EnumValues), len(s.EnumLabels))
		}
	}
}

func TestAnEscapeIsReadOrRefused(t *testing.T) {
	for in, want := range map[string]string{
		`"\x41\r\\\?\'"`:   "A\r\\?'",
		`"25\u2103"`:       "25℃",
		`"\U0001F600 end"`: "😀 end",
	} {
		if got, ok := stringExpr(in); !ok || got != want {
			t.Errorf("%s: got %q, %v", in, got, ok)
		}
	}
	for _, in := range []string{`"\q"`, `"\xZZ"`, `"\u21"`, `"\u21G3"`, `"no end`, "\"no\nend\"", `"no end\`} {
		if got, ok := stringExpr(in); ok {
			t.Errorf("%s was read as %q", in, got)
		}
	}
}

func TestCheckValueReadsEachTypesValues(t *testing.T) {
	low, high := 0.0, 10.0
	c := &Catalogue{Version: "1.2.3"}
	for _, kind := range []string{"bool", "bools", "enum", "enums", "float", "float_or_percent", "point", "string", "strings"} {
		c.Settings = append(c.Settings, Setting{Key: kind, Type: kind, Min: &low, Max: &high, EnumValues: []string{"a", "b"}})
	}
	for _, tc := range []struct {
		key   string
		value string
		want  string
	}{
		{"bool", `true`, ""}, {"bool", `0`, ""}, {"bool", `2`, "2 is not a bool"}, {"bool", `null`, "not a bool"},
		{"bools", `[true, 1, "false"]`, ""}, {"bools", `"1, 0"`, ""}, {"bools", `"1,maybe"`, "maybe is not a bool"},
		{"enum", `"a"`, ""}, {"enum", `1`, "not one of a, b"}, {"enums", `["a", "c"]`, "c is not one of a, b"},
		{"float", `"4.5"`, ""}, {"float", `true`, "not a number"}, {"float", `[1]`, "not a number"}, {"float", `10.5`, "above the maximum 10"},
		{"float_or_percent", `"400%"`, ""}, {"float_or_percent", `400`, "above the maximum"},
		{"string", `"a,b"`, ""}, {"string", `1`, "not a string"}, {"strings", `"a,b"`, ""}, {"strings", `["a", 1]`, "1 is not a string"},
		{"point", `"0x0,10x0"`, ""},
	} {
		var value any
		if err := json.Unmarshal([]byte(tc.value), &value); err != nil {
			t.Fatal(err)
		}
		got := c.CheckValue(tc.key, value)
		if (tc.want == "") != (got == "") || !strings.Contains(got, tc.want) {
			t.Errorf("%s=%s: %q, want %q", tc.key, tc.value, got, tc.want)
		}
	}
}
