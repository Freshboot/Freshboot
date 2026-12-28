package host

import (
	"testing"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func TestOwnNameIsSystemTraffic(t *testing.T) {
	log := &connectionLog{own: "FB-7K2Q"}
	log.add(protocol.Connection{ID: 1, Name: "fb-7k2q", System: new(false)})
	log.add(protocol.Connection{ID: 2, Name: "example.com", System: new(false)})
	log.add(protocol.Connection{ID: 3, Name: "fb-7k2q"})
	if !*log.waiting[0].System || *log.waiting[1].System || log.waiting[2].System != nil {
		t.Fatalf("got %v %v %v", *log.waiting[0].System, *log.waiting[1].System, log.waiting[2].System)
	}
}
