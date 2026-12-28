package guest

import (
	"context"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

// Linux can't read its screen as text yet.
func listElements(context.Context) (protocol.ElementsResult, error) {
	return protocol.ElementsResult{}, helper.ErrCantTell
}
