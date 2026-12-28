package apps

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/Freshboot/Freshboot/go/internal/helper"
	"github.com/Freshboot/Freshboot/go/internal/protocol"
)

const (
	byHandMessage = "The installer is open. Go through it like your users do, then open the app"
	folderOfLogs  = `C:\Windows\Temp`
)

func (m *Machine) installWindows(ctx context.Context, path string, options protocol.InstallParams, progress func(string)) (outcome, error) {
	kind := kindOf(options)
	if options.Mode == protocol.InstallManual {
		m.fromTheWeb(ctx, path)
		return m.open(ctx, path, byHandMessage)
	}
	progress("Installing " + baseName(path))
	switch kind {
	case kindMsi:
		log := newLog()
		return m.runSetup(ctx, setup{
			tool: "msi", program: "msiexec.exe", worker: "msiexec.exe", log: log, admin: true,
			line: "msiexec.exe /i " + quoted(path) + " /qn /norestart /l*v " + quoted(log) + words(options.Arguments),
		}, progress)
	case kindMsix, kindAppx:
		return m.addPackage(ctx, path, progress)
	case kindZip, kindTar:
		return m.unpack(ctx, path, options, progress)
	}
	return m.runExe(ctx, path, options, progress)
}

// runExe installs with the tool that made the installer. A program that is none
// is only opened.
func (m *Machine) runExe(ctx context.Context, path string, options protocol.InstallParams, progress func(string)) (outcome, error) {
	run := setup{tool: options.Installer, program: path}
	switch options.Installer {
	case "nsis":
		// /D has to be the last one, and people put it in their own.
		run.line = quoted(path) + " /S" + words(options.Arguments)
	case "inno":
		run.log = newLog()
		run.line = quoted(path) + " /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /LOG=" + quoted(run.log) + words(options.Arguments)
	case "wix":
		run.log = newLog()
		run.line = quoted(path) + " /quiet /norestart /log " + quoted(run.log) + words(options.Arguments)
	case "squirrel":
		run.log = folderOf(folderOf(path)) + `\AppData\Local\SquirrelTemp\SquirrelSetup.log`
		run.line = quoted(path) + " --silent" + words(options.Arguments)
	default:
		if len(options.Arguments) > 0 {
			// Somebody knows how this one works.
			run.line = quoted(path) + words(options.Arguments)
			if !looksLikeSetup(path) && options.Installer != "installshield" {
				break
			}
			return m.runSetup(ctx, run, progress)
		}
		if options.Installer == "installshield" || looksLikeSetup(path) {
			m.say("info", "Freshboot does not know how to run this installer by itself")
			return m.open(ctx, path, "Freshboot does not know this installer, so it is open for you. Go through it, or give the arguments for a quiet install in the settings of the app")
		}
	}
	if options.Installer == "" || options.Installer == "program" {
		m.say("info", "This is a program and no installer, so there is nothing to install")
		return outcome{apps: []protocol.App{{ID: path, Name: nameOf(baseName(path))}}}, nil
	}
	return m.runSetup(ctx, run, progress)
}

var setupName = regexp.MustCompile(`(?i)setup|install`)

func looksLikeSetup(path string) bool { return setupName.MatchString(baseName(path)) }

// setup is an installer that runs by itself.
type setup struct {
	// tool made it, and says what its exit codes mean.
	tool, line, program, worker string
	// log is a file it writes.
	log   string
	admin bool
}

// runSetup runs an installer as the person, and as an administrator when it only
// starts like that. That is what a double click does.
func (m *Machine) runSetup(ctx context.Context, run setup, progress func(string)) (none outcome, err error) {
	work := job{line: run.line, as: protocol.AsUser, program: run.program, worker: run.worker, direct: true}
	if run.admin {
		work.as = protocol.AsAdmin
	}
	code, output, err := m.do(ctx, work, progress)
	if errors.Is(err, helper.ErrNeedsAdmin) {
		work.as = protocol.AsAdmin
		code, output, err = m.do(ctx, work, progress)
	}
	log := ""
	if run.log != "" && ctx.Err() == nil {
		if log = m.read(ctx, run.log); log != "" {
			m.say("info", "The log of the installer:")
			m.keep(log)
		}
		if strings.HasPrefix(run.log, folderOfLogs) {
			_, _ = m.quietly(ctx, "cmd.exe /D /C del /F /Q "+quoted(run.log), protocol.AsAdmin)
		}
	}
	if err != nil {
		var problem *protocol.Error
		if errors.As(err, &problem) && problem.Code == codeWaiting && log != "" {
			problem.Details = useful(log)
		}
		return none, startProblem(err)
	}
	if restart[code] {
		return outcome{code: &code, message: restartNeeded}, nil
	}
	if code == 0 {
		return outcome{code: &code}, nil
	}
	text := log
	if text == "" {
		text = output
	}
	if words := recognize(text, m.system.Name); words != "" {
		return none, failed(codeMissing, useful(text), "%s (exit code %s)", words, codeText(code))
	}
	if words := codeWords(run.tool, code); words != "" {
		return none, failed(codeInstaller, useful(text), "The installer ended with exit code %s: %s", codeText(code), words)
	}
	return none, failed(codeInstaller, useful(text), "The installer ended with exit code %s", codeText(code))
}

// startProblem says why Windows did not even start a program.
func startProblem(err error) error {
	problem := protocol.AsError(err)
	if problem.Code != protocol.CodeInternal {
		return err
	}
	switch text := problem.Message; {
	case strings.Contains(text, "not a valid Win32"), strings.Contains(text, "not compatible with the version of Windows"):
		return failed(codeInstaller, nil, "Windows can't run this file. It is damaged or made for another processor")
	case strings.Contains(text, "virus or potentially unwanted"):
		return failed(codeInstaller, nil, "Microsoft Defender stopped this file, it says that it has a virus or unwanted software")
	default:
		return failed(codeInstaller, nil, "Windows did not start the installer: %s", text)
	}
}

// addPackage installs an MSIX package for the person.
func (m *Machine) addPackage(ctx context.Context, path string, progress func(string)) (none outcome, err error) {
	script := "try { Add-AppxPackage -Path " + m.single(path) + " -ErrorAction Stop } catch { [Console]::Out.WriteLine($_.Exception.Message); exit 1 }"
	m.say("info", "Add-AppxPackage -Path %s", m.single(path))
	code, output, err := m.do(ctx, job{line: powershell(script), as: protocol.AsUser, direct: true}, progress)
	if err != nil {
		return none, err
	}
	if code != 0 {
		return none, failed(codeInstaller, useful(output), "%s", packageProblem(output))
	}
	return outcome{code: &code}, nil
}

// fromTheWeb marks a file the way a browser does, so Windows warns about it like
// it does for everybody else.
func (m *Machine) fromTheWeb(ctx context.Context, path string) {
	script := "Set-Content -LiteralPath " + m.single(path) + " -Stream Zone.Identifier -Value \"[ZoneTransfer]`r`nZoneId=3\""
	if _, err := m.quietly(ctx, powershell(script), protocol.AsUser); err != nil {
		m.say("warning", "The file could not be marked as a download, so Windows warns less than usual")
	}
}

// quietly runs a small command of our own.
func (m *Machine) quietly(ctx context.Context, line, as string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	out, problems := &capped{most: 4 << 20}, &capped{most: 4 << 10}
	code, err := m.helper.Run(ctx, helper.Command{Line: line, As: as, Direct: true, Stdout: out, Stderr: problems})
	if err == nil && code != 0 {
		err = fmt.Errorf("it ended with code %d: %s", code, strings.TrimSpace(problems.text()))
	}
	return out.text(), err
}

// unpack puts an archive into its own folder and looks for the program in it.
func (m *Machine) unpack(ctx context.Context, path string, options protocol.InstallParams, progress func(string)) (none outcome, err error) {
	progress("Unpacking " + baseName(path))
	separator, find := "/", ""
	folder := folderOf(path) + "/" + safeName(baseName(path))
	var line string
	if m.windows() {
		separator = `\`
		folder = folderOf(path) + `\` + safeName(baseName(path))
		if _, err := m.quietly(ctx, `cmd.exe /D /C mkdir `+quoted(folder), protocol.AsUser); err != nil {
			return none, failed(codeInstaller, nil, "The folder for the archive could not be made: %v", err)
		}
		line = `C:\Windows\System32\tar.exe -xf ` + quoted(path) + " -C " + quoted(folder)
		find = powershell("Get-ChildItem -LiteralPath " + m.single(folder) + " -Recurse -File -Include *.exe,*.msi,*.msix,*.appx | Select-Object -First 500 | ForEach-Object { [Console]::Out.WriteLine($_.FullName) }")
	} else {
		tool := "tar -xf " + m.single(path) + " -C " + m.single(folder)
		if kindOf(options) == kindZip {
			tool = "if command -v unzip > /dev/null; then unzip -q -o " + m.single(path) + " -d " + m.single(folder) + "; else bsdtar -xf " + m.single(path) + " -C " + m.single(folder) + "; fi"
		}
		line = "mkdir -p " + m.single(folder) + " && " + tool
		find = "find " + m.single(folder) + ` -maxdepth 6 -type f \( -name '*.desktop' -o -name '*.deb' -o -name '*.rpm' -o -name '*.AppImage' -o -perm /111 \) ! -name '*.so*' | head -n 2000`
	}
	code, output, err := m.do(ctx, job{line: line, as: protocol.AsUser, direct: true}, progress)
	if err != nil {
		return none, err
	}
	if code != 0 {
		return none, failed(codeInstaller, useful(output), "The archive could not be unpacked. It is damaged or not complete")
	}
	list, err := m.quietly(ctx, find, protocol.AsUser)
	if err != nil {
		return none, err
	}
	name := options.App
	if name == "" {
		name = nameOf(options.File.Name)
	}
	programs, installers := sortPrograms(strings.Split(strings.ReplaceAll(list, "\r\n", "\n"), "\n"), folder+separator, name)
	switch {
	case len(programs) > 0:
		m.say("info", "Unpacked to %s", folder)
		return outcome{apps: programs}, nil
	case len(installers) > 0 && m.windows():
		return m.open(ctx, installers[0], "There is an installer in the archive. It is open for you: "+baseName(installers[0]))
	case len(installers) > 0:
		return none, failed(codeInstaller, nil, "There is no program in the archive, only an installer: %s. Test that file by itself", baseName(installers[0]))
	}
	return none, failed(codeInstaller, nil, "There is no program in this archive")
}

// safeName is a name for a folder without anything a shell could read.
func safeName(name string) string {
	for _, one := range endings {
		if strings.HasSuffix(strings.ToLower(name), one.end) {
			name = name[:len(name)-len(one.end)]
		}
	}
	name = strings.Trim(strings.Map(func(char rune) rune {
		if char < 0x80 && (letters(string(char)) != "" || strings.ContainsRune("-_ .", char)) {
			return char
		}
		return '_'
	}, name), " .")
	if name == "" {
		return "app"
	}
	return name[:min(len(name), 80)]
}

func newLog() string {
	return fmt.Sprintf(`%s\freshboot-%d.log`, folderOfLogs, time.Now().UnixNano())
}

// quoted puts a path in quotes for Windows. A path can't have one in it.
func quoted(path string) string { return `"` + strings.ReplaceAll(path, `"`, "") + `"` }

// single is a text for PowerShell and for sh, which end it in different ways.
func (m *Machine) single(text string) string {
	if m.windows() {
		return "'" + strings.NewReplacer("'", "''", "\u2018", "\u2018\u2018", "\u2019", "\u2019\u2019", "\u201a", "\u201a\u201a", "\u201b", "\u201b\u201b").Replace(text) + "'"
	}
	return "'" + strings.ReplaceAll(text, "'", `'\''`) + "'"
}

// property is an argument like INSTALLDIR=C:\Program Files\App. Windows
// Installer only takes it with the quotes behind the sign.
var property = regexp.MustCompile(`^([A-Za-z_][A-Za-z0-9_.]*=)(.*)$`)

// words are the arguments of a person at the end of a command line for Windows.
func words(all []string) string {
	var line strings.Builder
	for _, one := range all {
		line.WriteByte(' ')
		found := property.FindStringSubmatch(one)
		switch {
		case one != "" && !strings.ContainsAny(one, " \t\""):
			line.WriteString(one)
		case strings.HasPrefix(one, "/D="):
			// NSIS takes everything to the end and wants no quotes.
			line.WriteString(one)
		case found != nil:
			line.WriteString(found[1] + escaped(found[2]))
		default:
			line.WriteString(escaped(one))
		}
	}
	return line.String()
}

// escaped quotes one argument the way programs for Windows read it.
func escaped(argument string) string {
	var out strings.Builder
	out.WriteByte('"')
	slashes := 0
	for _, char := range argument {
		switch char {
		case '\\':
			slashes++
		case '"':
			// Those in front of a quote count double.
			out.WriteString(strings.Repeat(`\`, slashes+1))
			slashes = 0
		default:
			slashes = 0
		}
		out.WriteRune(char)
	}
	out.WriteString(strings.Repeat(`\`, slashes) + `"`)
	return out.String()
}

// powershell gives a command line that needs no quotes, whatever is in the
// script.
func powershell(script string) string {
	var wide []byte
	for _, unit := range utf16.Encode([]rune("$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; " + script)) {
		wide = binary.LittleEndian.AppendUint16(wide, unit)
	}
	return "powershell.exe -NoProfile -NonInteractive -EncodedCommand " + base64.StdEncoding.EncodeToString(wide)
}
