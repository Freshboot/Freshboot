package netwall

import (
	"io"
	"net"
	"testing"
	"time"
)

func blast(conn net.Conn) {
	b := make([]byte, 64<<10)
	for {
		if _, err := conn.Write(b); err != nil {
			return
		}
	}
}

func report(b *testing.B, bytes int64, took time.Duration) {
	b.ReportMetric(float64(bytes)*8/1e9/took.Seconds(), "Gbit/s")
	b.ReportMetric(0, "ns/op")
}

const benchChunk = 1 << 20

// BenchmarkDownload has the network of the machine in the same process, so it
// says less than the real speed.
func BenchmarkDownload(b *testing.B) {
	w := newWorld(b)
	w.tcp(public+":80", blast)
	conn, err := w.guest(internet).dialTCP(public + ":80")
	if err != nil {
		b.Fatal(err)
	}
	b.SetBytes(benchChunk)
	b.ReportAllocs()
	for b.Loop() {
		if _, err := io.CopyN(io.Discard, conn, benchChunk); err != nil {
			b.Fatal(err)
		}
	}
	report(b, int64(b.N)*benchChunk, b.Elapsed())
}

func BenchmarkUpload(b *testing.B) {
	w := newWorld(b)
	got := make(chan struct{}, 1)
	w.tcp(public+":80", func(conn net.Conn) {
		for {
			if _, err := io.CopyN(io.Discard, conn, benchChunk); err != nil {
				return
			}
			got <- struct{}{}
		}
	})
	conn, err := w.guest(internet).dialTCP(public + ":80")
	if err != nil {
		b.Fatal(err)
	}
	go blast(conn)
	b.SetBytes(benchChunk)
	for b.Loop() {
		<-got
	}
	report(b, int64(b.N)*benchChunk, b.Elapsed())
}

func BenchmarkConnect(b *testing.B) {
	w := newWorld(b)
	w.tcp(public+":80", hello200)
	g := w.guest(internet)
	g.link.(*link).newFlows.SetLimit(1e9)
	for b.Loop() {
		conn, err := g.dialTCP(public + ":80")
		if err != nil {
			b.Fatal(err)
		}
		_, _ = io.ReadAll(conn)
		_ = conn.Close()
	}
}

func BenchmarkAttach(b *testing.B) {
	w := newWorld(b)
	for b.Loop() {
		a, other := net.Pipe()
		link, err := w.Attach(a, internet, (&journal{}).add)
		if err != nil {
			b.Fatal(err)
		}
		_ = link.Close()
		_ = other.Close()
	}
}
