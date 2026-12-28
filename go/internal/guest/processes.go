package guest

import (
	"github.com/Freshboot/Freshboot/go/internal/helper"
)

// process is a running program. The start time tells two with the same id
// apart.
type process struct {
	helper.Process
	started uint64
}

func listProcesses(*call) (any, error) {
	all, err := snapshot()
	if err != nil {
		return nil, err
	}
	result := helper.ProcessesResult{Processes: make([]helper.Process, len(all))}
	for i, one := range all {
		detail(&one.Process)
		result.Processes[i] = one.Process
	}
	return result, nil
}

// addFamily puts every process below the known ones in family. The ones that
// are older than their parent have the id of a parent that is gone.
func addFamily(all []process, family map[int]process) {
	for grown := true; grown; {
		grown = false
		for _, one := range all {
			if _, known := family[one.ID]; known {
				continue
			}
			if parent, ok := family[one.Parent]; ok && one.ID != one.Parent && one.started >= parent.started {
				family[one.ID] = one
				grown = true
			}
		}
	}
}
