package screen

import (
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// The encoder adds pictures while the start of the file is written. Only the
// race detector sees when that goes wrong.
func TestPicturesArriveWhileTheFileBegins(t *testing.T) {
	picture := []byte{0, 0, 1, nalSPS, 1, 2, 3, 0, 0, 1, nalPPS, 1, 0, 0, 1, nalKeyFrame, 1}
	folder := t.TempDir()
	for number := range 20 {
		file, err := createMovie(filepath.Join(folder, strconv.Itoa(number)))
		if err != nil {
			t.Fatal(err)
		}
		file.setSize(64, 64)
		file.addPicture(time.Millisecond, true, picture)
		done := make(chan struct{})
		go func() {
			defer close(done)
			for at := range 200 {
				file.addPicture(time.Duration(at+2)*time.Millisecond, false, picture)
				file.addSound(time.Duration(at)*time.Millisecond, silence)
			}
		}()
		if err := file.flush(time.Second); err != nil {
			t.Error(err)
		}
		<-done
		if err := file.close(time.Second); err != nil {
			t.Error(err)
		}
	}
}
