package guest

import (
	"regexp"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

var (
	namePattern = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,13}[A-Za-z0-9])?$`)
	zonePattern = regexp.MustCompile(`^[A-Za-z0-9_+-]{1,32}(/[A-Za-z0-9_+-]{1,32}){0,2}$`)
)

// identity makes this copy different from the others. The person waits for it,
// so it only does what has to be done before anything else runs.
func (s *Service) identity(c *call) (any, error) {
	var identity helper.Identity
	if err := c.decode(&identity); err != nil {
		return nil, err
	}
	if !namePattern.MatchString(identity.Name) {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "This is not a good computer name")
	}
	if !zonePattern.MatchString(identity.TimeZone) {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "This is not a time zone")
	}
	if year := identity.Time.Year(); year < 2020 || year > 2100 {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "This is not the time")
	}
	if len(identity.Seed) < 16 || len(identity.Seed) > 4096 {
		return nil, protocol.Errorf(protocol.CodeBadRequest, "The new random data has the wrong size")
	}
	started := time.Now()
	if err := setIdentity(identity, func() time.Time { return identity.Time.Add(time.Since(started)) }); err != nil {
		return nil, err
	}
	go func() {
		afterIdentity()
		s.tellSession(methodNewIdentity)
	}()
	return s.facts(), nil
}
