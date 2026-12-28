package guest

import (
	"context"
	"errors"
	"io"
	"os"
	"os/user"
	"reflect"
	"time"

	"github.com/hashicorp/yamux"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Requests from the service itself. The host can't send them: they are not in
// a list the service passes on.
const (
	methodAbout       = "about"
	methodNewIdentity = "new_identity"
)

// aboutResult is what the service knows about the signed in person.
type aboutResult struct {
	User string `json:"user"`
	Home string `json:"home"`
}

// sessionHandlers are the requests that need a desktop.
var sessionHandlers = map[string]handler{
	helper.MethodPutFile: putFile,
	helper.MethodOpen:    open,
	helper.MethodWindows: func(c *call) (any, error) {
		windows, err := listWindows()
		return helper.WindowsResult{Windows: windows}, err
	},
	helper.MethodWatchWindows: watchWindows,
	helper.MethodElements: func(c *call) (any, error) {
		found, err := listElements(c.ctx)
		return found, err
	},
	helper.MethodApps: func(c *call) (any, error) {
		apps, err := listApps(c.ctx)
		return helper.AppsResult{Apps: apps[:min(len(apps), helper.MaxApps)]}, err
	},
	helper.MethodClipboard: func(*call) (any, error) {
		text, err := clipboard()
		if len(text) > helper.MaxClipboard {
			return nil, protocol.Errorf(protocol.CodeTooLarge, "There is too much text in the clipboard")
		}
		return helper.TextParams{Text: helper.Clean(text, helper.MaxClipboard)}, err
	},
	helper.MethodSetClipboard: func(c *call) (any, error) {
		var params helper.TextParams
		if err := c.decode(&params); err != nil {
			return nil, err
		}
		return nil, setClipboard(params.Text)
	},
	helper.MethodType: func(c *call) (any, error) {
		var params helper.TextParams
		if err := c.decode(&params); err != nil {
			return nil, err
		}
		return nil, typeText(helper.Clean(params.Text, helper.MaxTyped))
	},
	helper.MethodScreenSize: func(c *call) (any, error) {
		var size protocol.Display
		if err := c.decode(&size); err != nil {
			return nil, err
		}
		if size.Width < 320 || size.Height < 200 || size.Width > 8192 || size.Height > 8192 {
			return nil, protocol.Errorf(protocol.CodeBadRequest, "This is not a screen size")
		}
		return nil, setScreenSize(size)
	},
}

// ServeSession is the session part. It answers the service until the link ends.
func ServeSession(ctx context.Context, link io.ReadWriteCloser) error {
	sessionStart()
	mux, err := yamux.Server(link, helper.MuxConfig())
	if err != nil {
		return err
	}
	serveMux(ctx, mux, func(c *call) {
		switch c.method {
		case methodAbout:
			c.finish(about())
		case methodNewIdentity:
			newIdentity()
			c.finish(nil, nil)
		case helper.MethodRun:
			c.finish(run(c))
		default:
			handle, ok := sessionHandlers[c.method]
			if !ok {
				c.finish(nil, protocol.Errorf(protocol.CodeUnknownMethod, "The desktop part does not know this"))
				return
			}
			c.finish(handle(c))
		}
	})
	return errors.New("the service is gone")
}

func about() (any, error) {
	person, err := user.Current()
	if err != nil {
		return nil, err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	return aboutResult{User: helper.Clean(person.Username, 256), Home: home}, nil
}

// watchWindows looks many times a second. Every system has other events for
// this and some have none, and the looking stops with the request.
func watchWindows(c *call) (any, error) {
	c.listen()
	var last []helper.Window
	for first := true; ; first = false {
		windows, err := listWindows()
		if err != nil {
			return nil, err
		}
		if first || !reflect.DeepEqual(windows, last) {
			if err := c.item(helper.WindowsResult{Windows: windows}); err != nil {
				return nil, err
			}
			last = windows
		}
		select {
		case <-c.ctx.Done():
			return nil, c.ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}
