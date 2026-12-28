package apps

import (
	"context"
	"regexp"
	"strings"

	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

func (m *Machine) installLinux(ctx context.Context, path string, options protocol.InstallParams, progress func(string)) (none outcome, err error) {
	kind := kindOf(options)
	if options.Mode == protocol.InstallManual {
		if kind == kindAppImage || kind == kindBinary {
			return outcome{byHand: true, message: "The file is on the desktop. Allow it to run in its properties first, like your users have to"}, nil
		}
		return m.open(ctx, path, "The file is open. Go on like your users do, then open the app")
	}
	progress("Installing " + baseName(path))
	switch kind {
	case kindDeb:
		return m.installDeb(ctx, path, options, progress)
	case kindRpm:
		return m.installRpm(ctx, path, options, progress)
	case kindFlatpak:
		return m.installFlatpak(ctx, path, progress)
	case kindSnap:
		return m.installSnap(ctx, path, progress)
	case kindZip, kindTar:
		return m.unpack(ctx, path, options, progress)
	}
	// People do this in the properties of the file.
	if _, err := m.quietly(ctx, "chmod +x "+m.single(path), protocol.AsUser); err != nil {
		return none, err
	}
	m.say("info", "This runs without being installed. It was allowed to run, like people do in the properties of the file")
	return outcome{apps: []protocol.App{{ID: path, Name: nameOf(baseName(path))}}}, nil
}

// has says if a command is there.
func (m *Machine) has(ctx context.Context, command string) bool {
	_, err := m.quietly(ctx, "command -v "+command, protocol.AsUser)
	return err == nil
}

// english keeps the output in the words we look for.
const english = "LC_ALL=C.UTF-8 "

// extra are the arguments of a person, each one quoted.
func (m *Machine) extra(arguments []string) string {
	var line strings.Builder
	for _, one := range arguments {
		line.WriteString(" " + m.single(one))
	}
	return line.String()
}

var (
	oldLists  = regexp.MustCompile(`(?i)is not installable|unable to locate package|404 +not found|unable to fetch some archives|has no installation candidate`)
	unmetDeb  = regexp.MustCompile(`(?m)(?:Pre-)?Depends: ([^\s:,]+)(?::\w+)?((?: \([^)\n]{1,100}\))?) but `)
	otherArch = regexp.MustCompile(`package architecture \((\w+)\) does not match system \((\w+)\)`)
	newDebs   = regexp.MustCompile(`(?m)^The following additional packages will be installed:\n((?:  .*\n)+)`)
	unmetRpm  = regexp.MustCompile(`nothing provides (.{1,200}?) needed by`)
	otherRpm  = regexp.MustCompile(`(?i)does not have a compatible architecture|intended for a different architecture|incompatible architecture`)
	noNetwork = regexp.MustCompile(`(?i)temporary failure resolving|could not resolve|failed to fetch|cannot download|unable to connect|no route to host|connection (?:refused|timed out)|network is unreachable`)
)

func (m *Machine) installDeb(ctx context.Context, path string, options protocol.InstallParams, progress func(string)) (none outcome, err error) {
	if !m.has(ctx, "apt-get") {
		return none, failed(codeInstaller, nil, "%s does not use .deb packages", m.system.Name)
	}
	apt := english + "DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 "
	install := job{line: apt + "install -y" + m.extra(options.Arguments) + " " + m.single(path), as: protocol.AsAdmin}
	code, output, err := m.do(ctx, install, progress)
	if err != nil {
		return none, err
	}
	if code != 0 && oldLists.MatchString(output) {
		// Every Debian and Ubuntu asks for its lists by itself after a while. A
		// new copy only had no time for that.
		progress("Looking for the packages it needs")
		if _, _, err := m.do(ctx, job{line: apt + "update", as: protocol.AsAdmin}, progress); err != nil {
			return none, err
		}
		if code, output, err = m.do(ctx, install, progress); err != nil {
			return none, err
		}
	}
	if code == 0 {
		done := outcome{code: &code}
		if found := newDebs.FindStringSubmatch(output); found != nil {
			m.say("info", "It needed more packages, and %s had them: %s", m.system.Name, strings.Join(strings.Fields(found[1]), ", "))
		}
		return done, nil
	}
	if found := otherArch.FindStringSubmatch(output); found != nil {
		return none, failed(codeInstaller, useful(output), "This package is made for %s, and this machine is %s", found[1], found[2])
	}
	if names := unmet(unmetDeb, output); len(names) > 0 {
		return none, failed(codeMissing, useful(output), "It needs packages that %s does not have: %s", m.system.Name, strings.Join(names, ", "))
	}
	return none, m.managerProblem("apt-get", output, code)
}

func (m *Machine) installRpm(ctx context.Context, path string, options protocol.InstallParams, progress func(string)) (none outcome, err error) {
	if !m.has(ctx, "dnf") {
		return none, failed(codeInstaller, nil, "%s does not use .rpm packages", m.system.Name)
	}
	code, output, err := m.do(ctx, job{line: english + "dnf install -y" + m.extra(options.Arguments) + " " + m.single(path), as: protocol.AsAdmin}, progress)
	if err != nil {
		return none, err
	}
	switch {
	case code == 0:
		return outcome{code: &code}, nil
	case otherRpm.MatchString(output):
		return none, failed(codeInstaller, useful(output), "This package is made for another processor")
	}
	if names := unmet(unmetRpm, output); len(names) > 0 {
		return none, failed(codeMissing, useful(output), "It needs packages that %s does not have: %s", m.system.Name, strings.Join(names, ", "))
	}
	return none, m.managerProblem("dnf", output, code)
}

// managerProblem is what is left when nothing is missing.
func (m *Machine) managerProblem(tool, output string, code int) error {
	if noNetwork.MatchString(output) {
		return failed(codeMissing, useful(output), "It needs more packages, and they could not be downloaded")
	}
	return failed(codeInstaller, useful(output), "%s could not install it (exit code %d)", tool, code)
}

// unmet lists each missing package once.
func unmet(pattern *regexp.Regexp, output string) (names []string) {
	seen := map[string]bool{}
	for _, found := range pattern.FindAllStringSubmatch(output, 200) {
		name := strings.TrimSpace(strings.Join(found[1:], ""))
		if !seen[name] && len(names) < 20 {
			seen[name] = true
			names = append(names, name)
		}
	}
	return names
}

var noRuntime = regexp.MustCompile(`requires the runtime (\S{1,200}) which (?:was|is) not (?:found|installed)`)

func (m *Machine) installFlatpak(ctx context.Context, path string, progress func(string)) (none outcome, err error) {
	if !m.has(ctx, "flatpak") {
		return none, failed(codeMissing, nil, "%s has no Flatpak. People have to install it before they can use this file", m.system.Name)
	}
	code, output, err := m.do(ctx, job{line: english + "flatpak install --system -y --noninteractive " + m.single(path), as: protocol.AsAdmin}, progress)
	if err != nil {
		return none, err
	}
	if code == 0 {
		return outcome{code: &code}, nil
	}
	if found := noRuntime.FindStringSubmatch(output); found != nil {
		return none, failed(codeMissing, useful(output), "It needs the runtime %s, and %s has no source for it. People have to add one first, like Flathub", strings.TrimPrefix(found[1], "runtime/"), m.system.Name)
	}
	return none, m.managerProblem("flatpak", output, code)
}

func (m *Machine) installSnap(ctx context.Context, path string, progress func(string)) (none outcome, err error) {
	if !m.has(ctx, "snap") {
		return none, failed(codeMissing, nil, "%s has no snaps. People have to install snapd before they can use this file", m.system.Name)
	}
	// Dangerous only means that the file is not from the store.
	install := english + "snap install --dangerous "
	code, output, err := m.do(ctx, job{line: install + m.single(path), as: protocol.AsAdmin}, progress)
	if err == nil && code != 0 && strings.Contains(output, "classic confinement") {
		m.say("info", "It asks for classic confinement, so it gets no sandbox")
		code, output, err = m.do(ctx, job{line: install + "--classic " + m.single(path), as: protocol.AsAdmin}, progress)
	}
	if err != nil {
		return none, err
	}
	if code != 0 {
		return none, m.managerProblem("snap", output, code)
	}
	return outcome{code: &code}, nil
}
