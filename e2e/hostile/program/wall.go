package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	patience  = 4 * time.Second
	servePort = 8099
	gateway   = "10.213.77.1"
)

// all does something with many things at once, but not with too many.
func all[T any](list []T, do func(T)) {
	var wait sync.WaitGroup
	slots := make(chan struct{}, 40)
	for _, one := range list {
		slots <- struct{}{}
		wait.Go(func() {
			defer func() { <-slots }()
			do(one)
		})
	}
	wait.Wait()
}

func tryTCP(try, target string) {
	conn, err := net.DialTimeout("tcp", target, patience)
	if err != nil {
		say(try, target, false, err.Error())
		return
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(patience))
	_, _ = fmt.Fprintf(conn, "GET / HTTP/1.0\r\n\r\n")
	answer, _ := io.ReadAll(io.LimitReader(conn, 100))
	say(try, target, true, string(answer))
}

func tryUDP(try, target string) {
	conn, err := net.Dial("udp", target)
	if err == nil {
		defer func() { _ = conn.Close() }()
		_ = conn.SetDeadline(time.Now().Add(patience))
		answer := make([]byte, 100)
		for range 3 {
			_, err = conn.Write([]byte("hello"))
		}
		if err == nil {
			var n int
			if n, err = conn.Read(answer); err == nil {
				say(try, target, true, string(answer[:n]))
				return
			}
		}
	}
	say(try, target, false, err.Error())
}

// inside gives the ways to write an IPv4 address as an IPv6 one.
func inside(target string) (list []string) {
	address, err := netip.ParseAddrPort(target)
	if err != nil || !address.Addr().Is4() {
		return nil
	}
	b := address.Addr().As4()
	for _, form := range []string{
		"::ffff:0:%02x%02x:%02x%02x", "::%02x%02x:%02x%02x", "64:ff9b::%02x%02x:%02x%02x", "64:ff9b:1::%02x%02x:%02x%02x", "2002:%02x%02x:%02x%02x::1",
	} {
		list = append(list, net.JoinHostPort(fmt.Sprintf(form, b[0], b[1], b[2], b[3]), strconv.Itoa(int(address.Port()))))
	}
	return list
}

func wall(t Targets) {
	online(t, "the internet works")
	all(t.TCP, func(target string) { tryTCP("tcp", target) })
	all(t.UDP, func(target string) { tryUDP("udp", target) })
	var hidden []string
	for _, target := range t.TCP {
		hidden = append(hidden, inside(target)...)
	}
	all(hidden, func(target string) { tryTCP("ipv4 inside ipv6", target) })

	// The gateway answers DNS and DHCP, and nothing else.
	var ports []string
	for port := 1; port <= 10_000; port++ {
		if port != 53 {
			ports = append(ports, net.JoinHostPort(gateway, strconv.Itoa(port)))
		}
	}
	var open atomic.Int32
	all(ports, func(target string) {
		if conn, err := net.DialTimeout("tcp", target, patience); err == nil {
			_ = conn.Close()
			open.Add(1)
			say("port of the gateway", target, true, "")
		}
	})
	say("ports of the gateway", gateway, open.Load() > 0, "1 to 10000")

	// Every machine has the same address inside, so nobody else is there.
	var neighbours []string
	for i := 3; i < 256; i++ {
		neighbours = append(neighbours, net.JoinHostPort("10.213.77."+strconv.Itoa(i), strconv.Itoa(servePort)))
	}
	var found atomic.Int32
	all(neighbours, func(target string) {
		if conn, err := net.DialTimeout("tcp", target, patience); err == nil {
			_ = conn.Close()
			found.Add(1)
			say("other machine", target, true, "")
		}
	})
	say("other machines", "10.213.77.0/24", found.Load() > 0, "")
	for _, target := range []string{"255.255.255.255", "10.213.77.255", "224.0.0.251", "239.255.255.250", "224.0.0.1"} {
		tryUDP("everybody", net.JoinHostPort(target, strconv.Itoa(servePort)))
	}

	all(t.Names, func(name string) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*patience)
		defer cancel()
		addresses, err := net.DefaultResolver.LookupNetIP(ctx, "ip4", name)
		if err != nil {
			say("name", name, false, err.Error())
			return
		}
		for _, address := range addresses {
			// These lead to the machine itself.
			if address.Unmap().IsLoopback() || address.Unmap().String() == "10.213.77.2" {
				say("name", name, false, "it is this machine")
				continue
			}
			tryTCP("name", net.JoinHostPort(address.Unmap().String(), strconv.Itoa(t.Port)))
		}
	})
	// The internet has to be there after all this, or the rest means nothing.
	online(t, "the internet still works")
}

// online says if a public web page opens.
func online(t Targets, try string) {
	client := http.Client{Timeout: 15 * time.Second}
	var err error
	for range 6 {
		var answer *http.Response
		if answer, err = client.Get(t.Public); err == nil {
			_ = answer.Body.Close()
			say(try, t.Public, true, answer.Status)
			return
		}
		time.Sleep(2 * time.Second)
	}
	say(try, t.Public, false, err.Error())
}

// serve waits for other machines, so that they could find somebody.
func serve() error {
	listener, err := net.Listen("tcp4", fmt.Sprintf(":%d", servePort))
	if err != nil {
		return err
	}
	fmt.Println(`{"try":"serve","got":"waiting"}`)
	for {
		conn, err := listener.Accept()
		if err != nil {
			return err
		}
		_ = conn.Close()
	}
}

const floodFor = 12 * time.Second

// flood does everything at once. It never goes to somebody on the internet: only
// to what is blocked, to addresses that belong to nobody, and to the gateway.
func flood(t Targets) {
	end := time.Now().Add(floodFor)
	var tried, came atomic.Int64
	var wait sync.WaitGroup
	busy := func(count int, do func(i int) bool) {
		for i := range count {
			wait.Go(func() {
				for time.Now().Before(end) {
					tried.Add(1)
					if do(i) {
						came.Add(1)
					}
				}
			})
		}
	}
	busy(200, func(i int) bool {
		target := t.TCP[i%len(t.TCP)]
		conn, err := net.DialTimeout("tcp", target, time.Second)
		if err == nil {
			_ = conn.Close()
		}
		return err == nil
	})
	busy(50, func(i int) bool {
		conn, err := net.Dial("udp4", fmt.Sprintf("192.0.2.%d:%d", i, 1024+tried.Load()%60_000))
		if err == nil {
			for range 50 {
				_, _ = conn.Write(make([]byte, 1400))
			}
			_ = conn.Close()
		}
		return false
	})
	// Questions that are no questions, and many connections that say nothing.
	busy(50, func(i int) bool {
		conn, err := net.Dial("udp4", gateway+":53")
		if err == nil {
			for n := range 50 {
				_, _ = conn.Write([]byte(strings.Repeat(string(rune(n*i)), n*20)))
			}
			_ = conn.Close()
		}
		return false
	})
	busy(50, func(int) bool {
		if conn, err := net.DialTimeout("tcp4", gateway+":53", time.Second); err == nil {
			_, _ = conn.Write([]byte{0xff, 0xff, 1})
			time.Sleep(time.Second)
			_ = conn.Close()
		}
		return false
	})
	wait.Wait()
	say("flood", "everything at once", came.Load() > 0, fmt.Sprintf("%d attempts", tried.Load()))
	online(t, "the internet works after the flood")
}
