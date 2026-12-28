package fake

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/Freshboot/Freshboot/go/internal/changes"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	listTime = 300 * time.Millisecond
	kilobyte = 1 << 10
	megabyte = 1 << 20
)

// Changes implements host.Machine with what each fake app leaves. A machine
// without one has nothing but a hidden log.
func (m *machine) Changes(ctx context.Context) (*changes.Report, error) {
	if err := sleep(ctx, listTime); err != nil {
		return nil, err
	}
	m.mu.Lock()
	installed, gone := slices.Clone(m.apps), slices.Clone(m.gone)
	m.mu.Unlock()
	var all []changes.Entry
	switch m.spec.System.Family {
	case protocol.Android:
		for _, app := range installed {
			all = append(all, changes.Entry{
				Section: changes.Programs, Change: changes.Added, Name: "com.example." + strings.ToLower(app.Name), Title: app.Name,
				Value: "1.2.3", Size: 24 * megabyte,
				Permissions: []string{"android.permission.CAMERA", "android.permission.INTERNET"},
			})
		}
		return &changes.Report{Entries: all, TookMs: listTime.Milliseconds()}, nil
	case protocol.Windows:
		all = append(all, changes.Entry{
			Section: changes.Files, Change: changes.Changed, Name: `C:\Windows\System32\winevt\Logs\System.evtx`,
			Size: 68 * kilobyte, WasSize: 68 * kilobyte, Hidden: changes.System,
		})
		for _, app := range installed {
			all = append(all, onWindows(app.Name)...)
		}
		for _, app := range gone {
			all = append(all, leftOnWindows(app.Name)...)
		}
	default:
		all = append(all, changes.Entry{
			Section: changes.Files, Change: changes.Changed, Name: "/var/lib/systemd/timers/stamp-fstrim.timer", Hidden: changes.Idle,
		})
		for _, app := range installed {
			all = append(all, onLinux(app.Name)...)
		}
		for _, app := range gone {
			all = append(all, leftOnLinux(app.Name)...)
		}
	}
	return &changes.Report{Entries: all, TookMs: listTime.Milliseconds()}, nil
}

func added(section, name, value string, marks ...string) changes.Entry {
	return changes.Entry{Section: section, Change: changes.Added, Name: name, Value: value, Marks: marks}
}

func file(name string, size int64) changes.Entry {
	return changes.Entry{Section: changes.Files, Change: changes.Added, Name: name, Size: size}
}

func onWindows(app string) []changes.Entry {
	folder := `C:\Program Files\` + app
	service := added(changes.Services, app+"Update", folder+`\update.exe --service`, changes.StartsByItself, changes.RunsAsSystem)
	service.Start, service.Account = "automatic", "LocalSystem"
	task := added(changes.Tasks, `\`+app+` Update`, folder+`\update.exe --check`, changes.StartsByItself)
	task.Start, task.Account = "logon", "User"
	handler := added(changes.Handlers, strings.ToLower(app)+":", folder+`\`+app+`.exe "%1"`)
	handler.Title = app
	rule := added(changes.Firewall, "{5C3E1F0A-0000-4000-8000-000000000001}", "v2.33|Action=Allow|Active=TRUE|Dir=In|Protocol=6|LPort=8080|Name="+app+"|", changes.FirewallPort)
	rule.Title = app
	path := added(changes.Environment, "Path", `C:\Windows\system32;C:\Windows;`+folder, changes.Path)
	path.Change, path.Was = changes.Changed, `C:\Windows\system32;C:\Windows`
	all := []changes.Entry{
		added(changes.Programs, app, "1.2.3"), service, task, path, rule, handler,
		file(folder+`\`+app+`.exe`, 3*megabyte), file(folder+`\update.exe`, megabyte), file(folder+`\uninstall.exe`, 90*kilobyte),
	}
	parts := 12
	if strings.Contains(app, "large") {
		parts = 30_000
	}
	for i := range parts {
		all = append(all, file(fmt.Sprintf(`%s\resources\part-%d.dat`, folder, i+1), 10*kilobyte))
	}
	return slices.Concat(all, []changes.Entry{added(changes.Folders, folder, ""), added(changes.Folders, folder+`\resources`, "")}, leftOnWindows(app))
}

func leftOnWindows(app string) []changes.Entry {
	settings := file(`C:\Users\User\AppData\Roaming\`+app+`\settings.json`, 2*kilobyte)
	settings.Personal = true
	return []changes.Entry{
		file(`C:\ProgramData\`+app+`\install.log`, 4*kilobyte), settings,
		added(changes.Settings, `Software\`+app+`\InstallId`, "1234"),
	}
}

func onLinux(app string) []changes.Entry {
	service := added(changes.Services, strings.ToLower(app)+".service", "/usr/bin/"+app+" --service", changes.StartsByItself, changes.RunsAsSystem)
	service.Start, service.Account = "enabled", "root"
	program, menu := file("/usr/bin/"+app, 3*megabyte), file("/usr/share/applications/"+app+".desktop", 300)
	program.By, menu.By = app, app
	return append([]changes.Entry{added(changes.Programs, app, "1.2.3"), service, program, menu}, leftOnLinux(app)...)
}

func leftOnLinux(app string) []changes.Entry {
	settings := file("/home/user/.config/"+app+"/settings.json", 2*kilobyte)
	settings.Personal = true
	return []changes.Entry{file("/etc/"+cmp.Or(app, "app")+".conf", 200), settings}
}
