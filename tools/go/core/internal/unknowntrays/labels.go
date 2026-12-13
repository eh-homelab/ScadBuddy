package unknowntrays

import "fmt"

// external is the ams_id of the external spool holder.
const external = 255

// unitLabel is bambuddy/trays.py unit_label with no unit type: AMS-A, AMS-D, HT-A,
// External, and "Unit 32" for a unit whose id has no letter (a rack AMS, #10306).
func unitLabel(amsID int) string {
	switch {
	case amsID == external:
		return "External"
	case isHT(amsID):
		return fmt.Sprintf("HT-%c", rune(65+amsID-128))
	case amsID >= 0 && amsID <= 15:
		return fmt.Sprintf("AMS-%c", rune(65+amsID))
	default:
		return fmt.Sprintf("Unit %d", amsID)
	}
}

// isHT is whether amsID is an AMS-HT unit, 128-135.
func isHT(amsID int) bool { return amsID >= 128 && amsID <= 135 }

// TrayLabel is bambuddy/trays.py tray_label with no unit type: "AMS-D slot 4", the slot
// counted from 1.
func TrayLabel(amsID, trayID int) string {
	if isHT(amsID) {
		return unitLabel(amsID)
	}
	return fmt.Sprintf("%s slot %d", unitLabel(amsID), trayID+1)
}

// PlaceLabel is bambuddy/trays.py place_label: the printer and the tray label.
func PlaceLabel(printerName string, amsID, trayID int) string {
	return printerName + " " + TrayLabel(amsID, trayID)
}

// SpoolCode is a spool's code as a person reads it: S-12.
func SpoolCode(number int) string { return fmt.Sprintf("S-%d", number) }

// PlaceCode is a place's code as a person reads it: L-3.
func PlaceCode(number int) string { return fmt.Sprintf("L-%d", number) }
