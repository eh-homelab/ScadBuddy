package jsonv

import (
	"math"
	"testing"
)

// The table is Python 3.12's json.dumps of each float.
func TestAFloatIsWrittenAsPythonWritesIt(t *testing.T) {
	for _, c := range []struct {
		f    float64
		want string
	}{
		{0, "0.0"}, {1, "1.0"}, {1.5, "1.5"}, {1e5, "100000.0"}, {1e6, "1000000.0"},
		{123456789, "123456789.0"}, {1e15, "1000000000000000.0"},
		{9999999999999998, "9999999999999998.0"}, {1e16, "1e+16"}, {1.5e16, "1.5e+16"},
		{1e-4, "0.0001"}, {1e-5, "1e-05"}, {0.1, "0.1"}, {1.0 / 3, "0.3333333333333333"},
		{-2.5e7, "-25000000.0"}, {1e300, "1e+300"}, {5e-324, "5e-324"},
	} {
		if got := Float(c.f); got != c.want {
			t.Errorf("Float(%v) = %q, want %q", c.f, got, c.want)
		}
	}
}

// TestPydanticFloat holds PydanticFloat to pydantic_core.to_json, measured with pydantic
// 2.14.4.
func TestPydanticFloat(t *testing.T) {
	for f, want := range map[float64]string{
		1.0: "1.0", 0.1: "0.1", 1e-4: "0.0001", 1e-5: "0.00001", 1e-6: "1e-6", 1e-7: "1e-7",
		1.5e-7: "1.5e-7", 123.456: "123.456", 1e15: "1000000000000000.0", 1e16: "1e+16",
		1.5e16: "1.5e+16", 1e22: "1e+22", 1.2345678901234567e20: "1.2345678901234567e+20",
		5e-324: "5e-324", 1.7976931348623157e308: "1.7976931348623157e+308", -1.5e-10: "-1.5e-10",
		0.00012345: "0.00012345", 123456789012345.6: "123456789012345.6",
		9007199254740992.0: "9007199254740992.0", 1e300: "1e+300", math.Copysign(0, -1): "-0.0",
	} {
		if got := PydanticFloat(f); got != want {
			t.Errorf("PydanticFloat(%v) = %s, want %s", f, got, want)
		}
	}
}
