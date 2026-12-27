// Command freshboot-helper runs inside Windows and Linux machines. It does what the
// host asks over a virtio serial port and says truthfully how it went.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/Freshboot/Freshboot/go/internal/guest"
	"github.com/Freshboot/Freshboot/go/internal/version"
)

const usage = `freshboot-helper runs inside a Freshboot machine.

  install [--port PATH]  put it in its place and start it with the system
  service [--port PATH]  the part with the serial port, as root or SYSTEM
  session                the part in the desktop of the signed in person
  version                print the version
`

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "freshboot-helper:", err)
		os.Exit(1)
	}
}

func run(arguments []string) error {
	if len(arguments) == 0 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	flags := flag.NewFlagSet(arguments[0], flag.ExitOnError)
	port := flags.String("port", guest.DefaultPort, "path of the serial port")
	link := flags.String("link", "", "pipe to the service, set by the service itself")
	_ = flags.Parse(arguments[1:]) // Ends the program when it is wrong.

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	switch arguments[0] {
	case "version", "--version", "-version":
		fmt.Println(version.Version)
		return nil
	case "install":
		return guest.Install(ctx, *port)
	case "service":
		err := guest.RunService(ctx, *port)
		if errors.Is(err, context.Canceled) {
			return nil
		}
		return err
	case "session":
		return guest.RunSession(ctx, *link)
	case "signed-in":
		return guest.SignedIn(ctx)
	}
	fmt.Fprint(os.Stderr, usage)
	os.Exit(2)
	return nil
}
