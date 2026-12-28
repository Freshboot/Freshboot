//go:build linux

package android

import (
	"strings"
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func TestUIElements(t *testing.T) {
	found, err := uiElements(strings.NewReader(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node text="" class="android.widget.FrameLayout" bounds="[0,0][720,1600]" enabled="true">
    <node text="Save" class="android.widget.Button" clickable="true" enabled="false" bounds="[10,20][110,80]" />
    <node text="hello" hint="Name" class="android.widget.EditText" focused="true" enabled="true" bounds="[10,100][700,160]" />
    <node text="" resource-id="org.example:id/menu" class="android.widget.ImageButton" enabled="true" bounds="[600,20][700,80]" />
    <node text="Wifi" class="android.widget.Switch" checkable="true" checked="true" enabled="true" bounds="[0,200][720,260]" />
  </node>
</hierarchy>`))
	if err != nil {
		t.Fatal(err)
	}
	want := []protocol.Element{
		{Role: "other", X: 0, Y: 0, Width: 720, Height: 1600},
		{Role: "button", Name: "Save", X: 10, Y: 20, Width: 100, Height: 60, Disabled: true},
		{Role: "field", Name: "Name", Value: "hello", X: 10, Y: 100, Width: 690, Height: 60, Focused: true},
		{Role: "button", Name: "menu", X: 600, Y: 20, Width: 100, Height: 60},
		{Role: "switch", Name: "Wifi", Value: "on", X: 0, Y: 200, Width: 720, Height: 60},
	}
	if len(found.Elements) != len(want) {
		t.Fatalf("got %d elements: %+v", len(found.Elements), found.Elements)
	}
	for i, one := range found.Elements {
		if one != want[i] {
			t.Errorf("element %d: %+v, want %+v", i, one, want[i])
		}
	}
}
