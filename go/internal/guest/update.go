package guest

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// update puts a new program in the place of this one. The service manager
// starts it, because Run ends with ErrUpdated.
func (s *Service) update(c *call) (any, error) {
	var params helper.FileParams
	if err := c.decode(&params); err != nil {
		return nil, err
	}
	if params.Size <= 0 || params.Size > helper.MaxUpdate {
		return nil, protocol.Errorf(protocol.CodeTooLarge, "This is not a helper")
	}
	own, err := os.Executable()
	if err != nil {
		return nil, err
	}
	// Beside the old one, so it gets the same labels and the rename is atomic.
	next := own + ".new"
	if runtime.GOOS == "windows" {
		next += ".exe"
	}
	defer func() { _ = os.Remove(next) }()
	file, err := os.OpenFile(next, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755) //nolint:gosec // It is a program.
	if err != nil {
		return nil, err
	}
	err = receive(c, file, params)
	if closed := file.Close(); err == nil {
		err = closed
	}
	if err != nil {
		return nil, err
	}
	// One that can't even say its version would cut the machine off for good.
	// Windows that just started looks at a new program for a long time.
	ctx, cancel := context.WithTimeout(c.ctx, 2*time.Minute)
	defer cancel()
	if err := exec.CommandContext(ctx, next, "version").Run(); err != nil {
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		return nil, protocol.Errorf(protocol.CodeBadRequest, "The new helper does not start: %v", err)
	}
	if runtime.GOOS == "windows" {
		// A running program can be renamed there, but not replaced.
		old := own + ".old"
		_ = os.Remove(old)
		if err := os.Rename(own, old); err != nil {
			return nil, err
		}
		if err := os.Rename(next, own); err != nil {
			_ = os.Rename(old, own)
			return nil, err
		}
	} else if err := os.Rename(next, own); err != nil {
		return nil, err
	}
	select {
	case s.updated <- struct{}{}:
	default:
	}
	return nil, nil
}
