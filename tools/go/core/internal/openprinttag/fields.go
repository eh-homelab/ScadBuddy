package openprinttag

// The field tables of the specification's data/meta_fields.yaml, data/main_fields.yaml and
// data/aux_fields.yaml, and its enum tables, at commit 9794821
// (https://github.com/OpenPrintTag/openprinttag-specification/tree/979482192cd38f98066d4e64377c224d47810b14/data).
// A key the tables do not name (a deprecated key, a vendor key, a key added later) is unknown:
// it is listed and skipped.

type fieldType uint8

const (
	typeInt fieldType = iota
	typeNumber
	typeString
	typeUUID
	typeEnum
	typeEnumArray
	typeTimestamp
	typeRGBA
	typeLab
)

// field is one key of a section. max is a string's largest length in bytes or an enum array's
// largest count; low and high bound a number when high > 0.
type field struct {
	name      string
	typ       fieldType
	max       int
	low, high float64
	enum      map[int64]string
}

var metaFields = map[uint64]field{
	0: {name: "main_region_offset", typ: typeInt},
	1: {name: "main_region_size", typ: typeInt},
	2: {name: "aux_region_offset", typ: typeInt},
	3: {name: "aux_region_size", typ: typeInt},
}

// materialClasses is data/material_class_enum.yaml.
var materialClasses = map[int64]string{0: "FFF", 1: "SLA"}

// writeProtections is data/write_protection_enum.yaml.
var writeProtections = map[int64]string{0: "no", 1: "irreversible", 2: "protect_page_unlockable"}

// materialTypes is data/material_type_enum.yaml's abbreviations.
var materialTypes = map[int64]string{
	0: "PLA", 1: "PETG", 2: "TPU", 3: "ABS", 4: "ASA", 5: "PC", 6: "PCTG", 7: "PP", 8: "PA6",
	9: "PA11", 10: "PA12", 11: "PA66", 12: "CPE", 13: "TPE", 14: "HIPS", 15: "PHA", 16: "PET",
	17: "PEI", 18: "PBT", 19: "PVB", 20: "PVA", 21: "PEKK", 22: "PEEK", 23: "BVOH", 24: "TPC",
	25: "PPS", 26: "PPSU", 27: "PVC", 28: "PEBA", 29: "PVDF", 30: "PPA", 31: "PCL", 32: "PES",
	33: "PMMA", 34: "POM", 35: "PPE", 36: "PS", 37: "PSU", 38: "TPI", 39: "SBS", 40: "OBC",
	41: "EVA", 42: "PA612",
}

var mainFields = map[uint64]field{
	0:  {name: "instance_uuid", typ: typeUUID},
	1:  {name: "package_uuid", typ: typeUUID},
	2:  {name: "material_uuid", typ: typeUUID},
	3:  {name: "brand_uuid", typ: typeUUID},
	4:  {name: "gtin", typ: typeInt},
	5:  {name: "brand_specific_instance_id", typ: typeString, max: 16},
	6:  {name: "brand_specific_package_id", typ: typeString, max: 16},
	7:  {name: "brand_specific_material_id", typ: typeString, max: 16},
	8:  {name: "material_class", typ: typeEnum, enum: materialClasses},
	9:  {name: "material_type", typ: typeEnum, enum: materialTypes},
	10: {name: "material_name", typ: typeString, max: 63},
	52: {name: "material_abbreviation", typ: typeString, max: 7},
	11: {name: "brand_name", typ: typeString, max: 31},
	13: {name: "write_protection", typ: typeEnum, enum: writeProtections},
	14: {name: "manufactured_date", typ: typeTimestamp},
	55: {name: "country_of_origin", typ: typeString, max: 2},
	15: {name: "expiration_date", typ: typeTimestamp},
	16: {name: "nominal_netto_full_weight", typ: typeNumber},
	17: {name: "actual_netto_full_weight", typ: typeNumber},
	53: {name: "nominal_full_length", typ: typeNumber},
	54: {name: "actual_full_length", typ: typeNumber},
	18: {name: "empty_container_weight", typ: typeNumber},
	19: {name: "primary_color", typ: typeRGBA},
	59: {name: "primary_color_lab", typ: typeLab},
	60: {name: "primary_color_ral", typ: typeString, max: 16},
	20: {name: "secondary_color_0", typ: typeRGBA},
	21: {name: "secondary_color_1", typ: typeRGBA},
	22: {name: "secondary_color_2", typ: typeRGBA},
	23: {name: "secondary_color_3", typ: typeRGBA},
	24: {name: "secondary_color_4", typ: typeRGBA},
	27: {name: "transmission_distance", typ: typeNumber},
	28: {name: "tags", typ: typeEnumArray, max: 16},
	56: {name: "certifications", typ: typeEnumArray, max: 8},
	29: {name: "density", typ: typeNumber},
	30: {name: "filament_diameter", typ: typeNumber, low: 0.1, high: 1000},
	31: {name: "hardness_shore_a", typ: typeInt},
	32: {name: "hardness_shore_d", typ: typeInt},
	33: {name: "min_nozzle_diameter", typ: typeNumber, low: 0.01, high: 100},
	34: {name: "min_print_temperature", typ: typeInt},
	35: {name: "max_print_temperature", typ: typeInt},
	36: {name: "preheat_temperature", typ: typeInt},
	37: {name: "min_bed_temperature", typ: typeInt},
	38: {name: "max_bed_temperature", typ: typeInt},
	39: {name: "min_chamber_temperature", typ: typeInt},
	40: {name: "max_chamber_temperature", typ: typeInt},
	41: {name: "chamber_temperature", typ: typeInt},
	42: {name: "container_width", typ: typeInt},
	43: {name: "container_outer_diameter", typ: typeInt},
	44: {name: "container_inner_diameter", typ: typeInt},
	45: {name: "container_hole_diameter", typ: typeInt},
	46: {name: "viscosity_18c", typ: typeNumber},
	47: {name: "viscosity_25c", typ: typeNumber},
	48: {name: "viscosity_40c", typ: typeNumber},
	49: {name: "viscosity_60c", typ: typeNumber},
	50: {name: "container_volumetric_capacity", typ: typeNumber},
	51: {name: "cure_wavelength", typ: typeInt},
	57: {name: "drying_temperature", typ: typeInt},
	58: {name: "drying_time", typ: typeInt},
}

// consumedKey is aux_fields.yaml's consumed_weight, in grams.
const consumedKey = 0

var auxFields = map[uint64]field{
	consumedKey: {name: "consumed_weight", typ: typeNumber},
	1:           {name: "workgroup", typ: typeString, max: 8},
	2:           {name: "general_purpose_range_user", typ: typeString, max: 8},
	3:           {name: "last_stir_time", typ: typeTimestamp},
	4:           {name: "storage_location", typ: typeString, max: 8},
	5:           {name: "purchase_time", typ: typeTimestamp},
	6:           {name: "purchase_price", typ: typeNumber},
	7:           {name: "purchase_currency", typ: typeString, max: 3},
}
