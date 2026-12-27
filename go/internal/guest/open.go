package guest

import (
	"net/url"
	"strings"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// open opens something the way the signed in person would by clicking on it.
func open(c *call) (any, error) {
	var params helper.OpenParams
	if err := c.decode(&params); err != nil {
		return nil, err
	}
	target := params.Target
	what := target.ID
	switch target.Kind {
	case protocol.LaunchApp:
	case protocol.LaunchPath:
		what = target.Path
	case protocol.LaunchURL:
		what = target.URL
		address, err := url.Parse(what)
		if err != nil || address.Scheme != "http" && address.Scheme != "https" || address.Host == "" {
			return nil, protocol.Errorf(protocol.CodeBadRequest, "Only web addresses can be opened")
		}
		if len(params.Arguments) > 0 {
			return nil, protocol.Errorf(protocol.CodeBadRequest, "A web address takes no arguments")
		}
	default:
		return nil, protocol.Errorf(protocol.CodeBadRequest, "This can't be opened")
	}
	if what == "" || strings.ContainsRune(what, 0) {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "There is nothing to open")
	}
	process, err := openTarget(target, params.Arguments)
	return helper.ProcessParams{Process: process}, err
}
