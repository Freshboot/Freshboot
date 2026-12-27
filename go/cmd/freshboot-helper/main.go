// Command freshboot-helper runs inside Windows and Linux machines. It does what the
// host asks over a virtio serial port and says truthfully how it went.
package main

import (
	"flag"
	"fmt"
	"os"

	"github.com/Freshboot/Freshboot/go/internal/version"
)

func main() {
	showVersion := flag.Bool("version", false, "print the version")
	flag.Parse()
	if *showVersion {
		fmt.Println(version.Version)
		return
	}
	fmt.Fprintln(os.Stderr, "freshboot-helper can only print its version so far")
	os.Exit(1)
}
