package filamentpresets

// MirrorState is a preset's mirror in Bambuddy, from its columns (plan ruling R9):
// none for a process preset; bambuddy_owned for a preset Bambuddy made; sent when
// Bambuddy holds this document; failed when the last send failed and Bambuddy lacks it;
// else pending. A mirror_error beside sent is the note of a lost create, shown as a note.
func MirrorState(kind, source, sha256 string, mirroredSHA256, mirrorError *string) string {
	switch {
	case kind == "process":
		return "none"
	case source == "bambuddy":
		return "bambuddy_owned"
	case mirroredSHA256 != nil && *mirroredSHA256 == sha256:
		return "sent"
	case mirrorError != nil && *mirrorError != "":
		return "failed"
	default:
		return "pending"
	}
}
