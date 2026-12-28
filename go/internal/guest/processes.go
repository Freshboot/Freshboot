package guest

import (
	"github.com/Freshboot/Freshboot/go/internal/helper"
)

func listProcesses(*call) (any, error) {
	all, err := snapshot()
	if err != nil {
		return nil, err
	}
	result := helper.ProcessesResult{Processes: all}
	for i := range all {
		detail(&all[i])
	}
	return result, nil
}

// addFamily puts every process below the known ones in family. The ones that
// are older than their parent have the id of a parent that is gone.
func addFamily(all []helper.Process, family map[int]helper.Process) {
	for grown := true; grown; {
		grown = false
		for _, one := range all {
			if _, known := family[one.ID]; known {
				continue
			}
			if parent, ok := family[one.Parent]; ok && one.ID != one.Parent && one.Started >= parent.Started {
				family[one.ID] = one
				grown = true
			}
		}
	}
}
