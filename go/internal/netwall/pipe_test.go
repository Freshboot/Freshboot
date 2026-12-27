package netwall

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// sent runs frames of 1000 bytes through one direction and gives when each came
// out. The clock is not real, so the times are exact.
func sent(t *testing.T, l line, frames int, every time.Duration) (out []time.Duration) {
	synctest.Test(t, func(*testing.T) {
		start := time.Now()
		p := newPipe(l, func(batch []*frame) {
			for _, f := range batch {
				out = append(out, time.Since(start))
				f.free()
			}
		})
		done := make(chan struct{})
		go p.run(done)
		for range frames {
			p.push(newFrame(1000))
			time.Sleep(every)
		}
		time.Sleep(time.Minute)
		close(done)
		synctest.Wait()
	})
	return out
}

func TestPipeDelay(t *testing.T) {
	for _, at := range sent(t, line{delay: 100 * time.Millisecond}, 1, 0) {
		if at != 100*time.Millisecond {
			t.Errorf("came out after %s", at)
		}
	}
}

func TestPipeRate(t *testing.T) {
	// 100 KB a second takes 10 ms for each frame.
	out := sent(t, line{rate: 100_000}, 20, 0)
	if len(out) != 20 || out[0] != 10*time.Millisecond || out[19] != 200*time.Millisecond {
		t.Errorf("%v", out)
	}
	// Three times too much: what does not fit in 32 KB is dropped.
	out = sent(t, line{rate: 100_000}, 3000, 10*time.Millisecond/3)
	if len(out) < 1000 || len(out) > 1040 {
		t.Errorf("%d of 3000 came out", len(out))
	}
}

func TestPipeLoss(t *testing.T) {
	out := sent(t, line{loss: 0.1}, 10_000, time.Microsecond)
	if len(out) < 8700 || len(out) > 9300 {
		t.Errorf("%d of 10000 came out with 10%% loss", len(out))
	}
	if out := sent(t, line{loss: 1}, 100, 0); len(out) != 0 {
		t.Errorf("%d came out with all lost", len(out))
	}
	if out := sent(t, line{offline: true}, 100, 0); len(out) != 0 {
		t.Errorf("%d came out while offline", len(out))
	}
}

func TestPipeJitterKeepsOrder(t *testing.T) {
	out := sent(t, line{delay: 100 * time.Millisecond, jitter: 50 * time.Millisecond}, 500, 20*time.Millisecond)
	low, high := time.Hour, time.Duration(0)
	for i, at := range out {
		if i > 0 && at < out[i-1] {
			t.Fatal("a frame came out before an older one")
		}
		took := at - time.Duration(i)*20*time.Millisecond
		low, high = min(low, took), max(high, took)
	}
	if len(out) != 500 || low < 50*time.Millisecond || low > 70*time.Millisecond || high > 150*time.Millisecond || high < 130*time.Millisecond {
		t.Errorf("%d frames took %s to %s", len(out), low, high)
	}
}

func TestPipeChange(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		count := 0
		p := newPipe(line{delay: time.Minute}, func(batch []*frame) { count += len(batch) })
		done := make(chan struct{})
		go p.run(done)
		for range 3 {
			p.push(newFrame(100))
		}
		synctest.Wait()
		p.set(line{})
		synctest.Wait()
		if count != 3 {
			t.Errorf("%d of 3 came out when the delay ended", count)
		}
		p.set(line{delay: time.Minute})
		p.push(newFrame(100))
		p.set(line{offline: true})
		p.set(line{})
		time.Sleep(time.Hour)
		if count != 3 || p.bytes != 0 {
			t.Errorf("%d came out, %d bytes wait", count, p.bytes)
		}
		close(done)
	})
}

func TestPipeIsBounded(t *testing.T) {
	p := newPipe(line{delay: time.Hour}, nil)
	for range 20_000 {
		p.push(newFrame(1000))
	}
	if p.bytes > pipeBytes || p.bytes < pipeBytes-1000 {
		t.Errorf("%d bytes wait", p.bytes)
	}
}

func TestLines(t *testing.T) {
	up, down := lines(protocol.NetworkConditions{DelayMs: 100, JitterMs: 20, LossPercent: 1, DownKbps: 8000, UpKbps: 800})
	if up.delay != 50*time.Millisecond || down.jitter != 10*time.Millisecond || up.loss != 0.01 || down.rate != 1e6 || up.rate != 1e5 {
		t.Errorf("%+v %+v", up, down)
	}
}
