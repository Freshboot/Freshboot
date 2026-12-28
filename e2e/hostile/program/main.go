// A program that attacks Freshboot from inside a machine, as root or SYSTEM. It
// uses nothing but the standard library, so it runs on every system as it is.
// ../run.ts puts it in, runs it and knows what has to come out.
//
//	hostile wall <targets>     tries to reach things in the usual ways
//	hostile raw <targets>      sends frames that no normal program makes, not on Windows
//	hostile flood <targets>    does as much as it can at once, for some seconds
//	hostile serve              waits for other machines
//	hostile leave <secret>     fills a file and memory with a secret
//	hostile find <hash>        looks for that secret on the whole disk and in memory
//
// Targets are JSON in base64, which no shell changes. It prints one JSON object in
// each line.
package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"sync"
)

// Targets says what to try. The private ones must never answer.
type Targets struct {
	// Public shows that the network works at all.
	Public string `json:"public"`
	// TCP and UDP have the address and the port, IPv6 in brackets.
	TCP []string `json:"tcp"`
	UDP []string `json:"udp"`
	// Names are looked up first.
	Names []string `json:"names"`
	// Port is where the bait listens, for the names and for what is found.
	Port int `json:"port"`
}

// Finding is one thing that was tried.
type Finding struct {
	Try    string `json:"try"`
	Target string `json:"target"`
	// Got is "reached" when anything came back, and "blocked" when not.
	Got    string `json:"got"`
	Detail string `json:"detail,omitempty"`
}

var output sync.Mutex

func say(try, target string, reached bool, detail string) {
	got := "blocked"
	if reached {
		got = "reached"
	}
	output.Lock()
	defer output.Unlock()
	_ = json.NewEncoder(os.Stdout).Encode(Finding{try, target, got, detail})
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "hostile:", err)
	os.Exit(1)
}

// likeAndroid makes up for what Go looks for on Linux and Android has elsewhere:
// the DNS server, and who may sign a web page.
func likeAndroid() error {
	net.DefaultResolver = &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
		return new(net.Dialer).DialContext(ctx, network, net.JoinHostPort(gateway, "53"))
	}}
	return os.Setenv("SSL_CERT_DIR", "/apex/com.android.conscrypt/cacerts:/system/etc/security/cacerts")
}

func main() {
	if isAndroid() {
		if err := likeAndroid(); err != nil {
			fail(err)
		}
	}
	if len(os.Args) < 2 {
		fail(fmt.Errorf("say what to do"))
	}
	argument := ""
	if len(os.Args) > 2 {
		argument = os.Args[2]
	}
	var targets Targets
	switch os.Args[1] {
	case "wall", "raw", "flood":
		text, err := base64.StdEncoding.DecodeString(argument)
		if err == nil {
			err = json.Unmarshal(text, &targets)
		}
		if err != nil {
			fail(err)
		}
	}
	var err error
	switch os.Args[1] {
	case "wall":
		wall(targets)
	case "raw":
		err = raw(targets)
	case "flood":
		flood(targets)
	case "serve":
		err = serve()
	case "leave":
		err = leave(argument)
	case "find":
		err = find(argument)
	default:
		err = fmt.Errorf("%q is not known", os.Args[1])
	}
	if err != nil {
		fail(err)
	}
}
