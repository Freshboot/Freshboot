// Command freshboot is the command line tool for a Freshboot server.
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
	fmt.Fprintln(os.Stderr, "freshboot can only print its version so far")
	os.Exit(1)
}
