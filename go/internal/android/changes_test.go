//go:build linux

package android

import (
	"slices"
	"testing"
)

func TestReadPackage(t *testing.T) {
	const text = `Packages:
  Package [com.example.app] (1a2b3c4):
    appId=10190
    versionCode=7 minSdk=24 targetSdk=35
    versionName=2.1 beta
    declared permissions:
      com.example.app.OWN: prot=signature, INSTALLED
    requested permissions:
      android.permission.INTERNET
      android.permission.CAMERA
      android.permission.READ_EXTERNAL_STORAGE: restricted=true
    install permissions:
      android.permission.INTERNET: granted=true
`
	version, permissions := readPackage(text)
	want := []string{"android.permission.CAMERA", "android.permission.INTERNET", "android.permission.READ_EXTERNAL_STORAGE"}
	if version != "2.1 beta" || !slices.Equal(permissions, want) {
		t.Fatalf("got %q and %v", version, permissions)
	}
}
