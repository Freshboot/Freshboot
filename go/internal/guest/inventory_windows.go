package guest

import (
	"context"
	"io/fs"
	"os"
	"strings"

	"github.com/Freshboot/Freshboot/go/internal/inventory"
)

var inventoryRoot = os.Getenv("SystemDrive") + `\`

var inventoryParts []func(context.Context) ([]inventory.Item, error)

// skipInventory leaves out links to other folders, so nothing is there twice.
func skipInventory(path string, info, _ fs.FileInfo) bool {
	switch strings.ToLower(info.Name()) {
	case "pagefile.sys", "swapfile.sys", "hiberfil.sys", "system volume information", "$recycle.bin":
		return len(path) <= len(inventoryRoot)+len(info.Name())
	}
	return info.Mode()&fs.ModeIrregular != 0
}

func hasSettings(path string) bool {
	path = strings.ToLower(path[len(inventoryRoot):])
	return strings.HasPrefix(path, `users\`) || strings.HasPrefix(path, `programdata\`)
}

func goLast() func() { return func() {} }
