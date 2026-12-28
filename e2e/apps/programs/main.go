// A small app that behaves in one way, which build.sh sets. It uses nothing but
// the standard library, so it runs on every system as it is.
package main

import (
	"fmt"
	"os"
	"runtime/debug"
	"time"
)

// does is what it does after it was opened:
//
//	window       it shows a window
//	no-window    it runs and shows nothing
//	ends         it prints a reason and ends with code 3
//	crash        it crashes
//	crash-later  it shows a window and crashes a minute later
var does = "window"

func main() {
	switch does {
	case "no-window":
	case "ends":
		fmt.Fprintln(os.Stderr, "demo: the file settings.json is missing")
		os.Exit(3)
	case "crash":
		crash()
	case "crash-later":
		go show("Freshboot Demo")
		time.Sleep(time.Minute)
		crash()
	default:
		show("Freshboot Demo")
	}
	time.Sleep(time.Hour)
}

// crash ends the way a broken program does, so the system notices it too.
func crash() {
	debug.SetTraceback(traceback)
	var nothing *int
	*nothing = 1
}

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "demo:", err)
		os.Exit(1)
	}
}
