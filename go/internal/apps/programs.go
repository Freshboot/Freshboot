package apps

import (
	"cmp"
	"regexp"
	"slices"
	"strings"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// notPrograms are files in an archive that can run and are not the app.
var notPrograms = regexp.MustCompile(`(?i)\.(?:sh|py|pl|so|dll|txt|md|html|json|js|bash|zsh|fish|bat|cmd|ps1)$|chrome[-_]sandbox|crashpad|crashreport|elevate\.exe|notification_helper|updater?\.exe|7z[ar]?\.exe|vc_?redist`)

// sortPrograms splits the files of an archive into programs and installers, the
// best match for the name first.
func sortPrograms(files []string, folder, name string) (programs []protocol.App, installers []string) {
	type offer struct {
		app   protocol.App
		score int
	}
	var offers []offer
	for _, file := range files {
		inside, found := strings.CutPrefix(file, folder)
		if !found || inside == "" || helper.Clean(file, maxID) != file {
			continue
		}
		base := baseName(inside)
		lower := strings.ToLower(base)
		ending := lower[strings.LastIndexByte(lower, '.')+1:]
		switch {
		case slices.Contains([]string{kindMsi, kindMsix, kindAppx, kindDeb, kindRpm}, ending),
			ending == kindExe && looksLikeSetup(file[len(file)-len(base):]):
			installers = append(installers, file)
			continue
		case notPrograms.MatchString(base), isExtra(helper.App{Path: base}):
			continue
		}
		title := base
		if slices.Contains([]string{kindExe, "desktop", kindAppImage}, ending) {
			title = stem(base)
		}
		// The deeper it is, the less it is the app.
		depth := strings.Count(inside, "/") + strings.Count(inside, `\`)
		score := likeness(helper.App{Name: title}, name) - 5*depth
		if ending == "desktop" {
			score += 3
		}
		offers = append(offers, offer{protocol.App{ID: file, Name: title}, score})
	}
	slices.SortStableFunc(offers, func(a, b offer) int { return cmp.Compare(b.score, a.score) })
	for _, one := range offers[:min(len(offers), maxOffered)] {
		programs = append(programs, one.app)
	}
	return programs, installers
}
