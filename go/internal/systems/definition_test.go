package systems

import (
	"bytes"
	"net/url"
	"testing"

	"github.com/ProtonMail/go-crypto/openpgp"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func TestEveryDefinitionIsComplete(t *testing.T) {
	places := map[int]bool{}
	for _, d := range Definitions() {
		t.Run(string(d.ID), func(t *testing.T) {
			canBuild := len(d.Downloads) > 0
			if d.Name == "" || d.Version == "" || places[d.Place] || canBuild && (d.Note == "" || d.DiskGb == 0 || d.BuildGb == 0) {
				t.Errorf("something is missing, or another one has its place: %+v", d)
			}
			places[d.Place] = true
			if _, err := d.hash(); err != nil {
				t.Error(err)
			}
			files, err := d.Files()
			if err != nil {
				t.Fatal(err)
			}
			for _, download := range d.Downloads {
				for _, address := range []string{download.URL, download.Checksums, download.Signature} {
					if parsed, err := url.Parse(address); err != nil || address != "" && parsed.Scheme != "https" {
						t.Errorf("%q is not a safe address", address)
					}
				}
				if (download.SHA256 == "") == (download.Checksums == "") {
					t.Error("a download needs a hash or a list of checksums")
				}
				if download.Key == "" {
					continue
				}
				if _, err := openpgp.ReadArmoredKeyRing(bytes.NewReader(files[download.Key])); err != nil {
					t.Errorf("the key can't be read: %v", err)
				}
			}
			for _, check := range d.Checks {
				if check.Name == "" || check.Run == "" || check.As != protocol.AsUser && check.As != protocol.AsAdmin {
					t.Errorf("a check is not complete: %+v", check)
				}
			}
			if d.Family == protocol.Linux && canBuild {
				for _, name := range []string{"setup.sh", "update.sh", "finish.sh", "seed/meta-data", "seed/user-data"} {
					if files[name] == nil {
						t.Errorf("%s is missing", name)
					}
				}
			}
		})
	}
}
