package apps

import (
	"cmp"
	"fmt"
	"regexp"
	"strings"
)

// restart are the exit codes of Windows installers that worked and want a
// restart.
var restart = map[int]bool{3010: true, 1641: true}

const restartNeeded = "It is installed, and Windows wants a restart before everything works"

// installerCodes are the exit codes of Windows Installer that people run into.
// WiX and many others pass them on.
var installerCodes = map[int]string{
	5:    "access was denied",
	740:  "it needs the rights of an administrator",
	1601: "Windows Installer did not answer",
	1602: "it was cancelled",
	1603: "a step of the installation failed",
	1604: "it was stopped before it was done",
	1605: "the product is not installed",
	1612: "the source of the installer is missing",
	1613: "it needs a newer Windows Installer",
	1618: "another installation is running",
	1619: "the package could not be opened",
	1620: "this is not a valid Windows Installer package",
	1624: "a transform could not be applied",
	1625: "a policy of this system does not allow it",
	1632: "the folder for temporary files is full or can't be used",
	1633: "it was made for another processor",
	1638: "another version of it is installed already",
	1639: "the command line of the installer is wrong",
	1654: "this installer does not work on this version of Windows",
}

// innoCodes are those of Inno Setup.
var innoCodes = map[int]string{
	1: "the installer could not start",
	2: "it was cancelled before the installation began",
	3: "it could not go from one step to the next",
	4: "copying or changing something failed",
	5: "it was cancelled during the installation",
	6: "it was stopped by a debugger",
	7: "it can't go on on this system",
	8: "Windows has to restart before it can be installed",
}

// nsisCodes are those of NSIS.
var nsisCodes = map[int]string{
	1: "it was cancelled",
	2: "the installer stopped itself",
}

// statusCodes are ways Windows ends a program, as unsigned numbers.
var statusCodes = map[uint32]string{
	0xC0000005: "it used memory that does not belong to it",
	0xC000001D: "it used an instruction this processor does not have",
	0xC0000094: "it divided by zero",
	0xC00000FD: "it ran out of stack",
	0xC0000135: "a DLL it needs is missing",
	0xC0000139: "a DLL has not what it needs",
	0xC0000142: "a DLL could not start",
	0xC000007B: "a DLL is made for another processor",
	0xC0000374: "it damaged its own memory",
	0xC0000409: "it noticed a serious error and stopped itself",
	0x80000003: "it stopped itself",
	0xE0434352: "an error in .NET code was not handled",
	0xE06D7363: "an error in C++ code was not handled",
	// Those of the program that starts .NET apps.
	0x80008083: "the .NET files of the app don't fit together",
	0x80008096: "the .NET version it needs is not installed",
}

// packageCodes are what Windows says about MSIX packages.
var packageCodes = map[string]string{
	"0x800B0109": "Windows does not trust the certificate this package is signed with. It has to be in the trusted certificates of the computer first",
	"0x800B010A": "Windows can't check the certificate this package is signed with",
	"0x800B0100": "This package is not signed. Windows only installs signed packages",
	"0x800B0101": "The certificate this package is signed with has expired",
	"0x80073CF0": "The package can't be opened. It is damaged or not signed",
	"0x80073CF3": "The package needs another package that is not here, or was made for another processor or a newer Windows",
	"0x80073CF9": "Windows could not install the package",
	"0x80073CFB": "The same package is there already, with other contents",
	"0x80073CFD": "The package needs a newer Windows",
	"0x80073CFF": "Windows only allows signed packages here",
	"0x80073D06": "A newer version of this package is there already",
	"0x80073D10": "The package was made for another processor",
	"0x80080204": "The manifest of the package is wrong",
	"0x8007000B": "The package was made for another processor",
}

var hresult = regexp.MustCompile(`(?i)0x8[0-9A-F]{7}`)

// packageProblem reads the answer of Windows about an MSIX package.
func packageProblem(output string) string {
	for _, code := range hresult.FindAllString(output, 20) {
		code = "0x" + strings.ToUpper(code[2:])
		if words := packageCodes[code]; words != "" {
			return fmt.Sprintf("%s (%s)", words, code)
		}
	}
	return "Windows did not install the package"
}

// codeWords says what an exit code of an installer means, or nothing.
func codeWords(installer string, code int) string {
	status := uint32(code) //nolint:gosec // The same bits, Windows has no sign here.
	switch installer {
	case "inno":
		if words := innoCodes[code]; words != "" {
			return words
		}
	case "nsis":
		if words := nsisCodes[code]; words != "" {
			return words
		}
	}
	// WiX gives them as an HRESULT.
	if status>>16 == 0x8007 {
		code = int(status & 0xFFFF)
	}
	return cmp.Or(installerCodes[code], statusCodes[status])
}

// codeText writes an exit code the way people look it up.
func codeText(code int) string {
	if status := uint32(code); code < 0 || status >= 0x80000000 { //nolint:gosec // The same bits.
		return fmt.Sprintf("0x%08X", status)
	}
	return fmt.Sprint(code)
}

// known are lines of programs that say what is missing. The words get what the
// pattern found and the name of the system.
var known = []struct {
	pattern *regexp.Regexp
	words   func(found []string, system string) string
}{
	{regexp.MustCompile(`(?i)error loading libfuse\.so\.2|AppImages require FUSE|libfuse\.so\.2: cannot open`), func(_ []string, system string) string {
		return "This AppImage needs FUSE 2 (libfuse.so.2), and " + system + " does not have it. People have to install it first"
	}},
	{regexp.MustCompile(`(?i)fuse: failed to exec fusermount|fusermount3?: (?:command )?not found|fuse: device not found`), func(_ []string, system string) string {
		return "This AppImage needs FUSE, and " + system + " does not have it. People have to install it first"
	}},
	{regexp.MustCompile(`error while loading shared libraries: ([^:\s]{1,200}):`), func(found []string, system string) string {
		return "It needs the library " + found[1] + ", and " + system + " does not have it"
	}},
	{regexp.MustCompile("version `(GLIBC(?:XX)?_[0-9.]{1,20})' not found"), func(found []string, system string) string {
		return "It needs " + strings.Replace(found[1], "_", " ", 1) + ", and " + system + " has an older one"
	}},
	{regexp.MustCompile(`(?i)No usable sandbox|SUID sandbox helper binary was found, but is not configured`), func(_ []string, system string) string {
		return system + " does not let this app make its sandbox. It has to be installed in another way or bring an AppArmor profile"
	}},
	{regexp.MustCompile(`(?s)You must install (?:or update )?\.NET.*?Framework: '([\w.]{1,100})', version '([\w.]{1,50})'`), func(found []string, system string) string {
		return "It needs .NET " + found[2] + " (" + found[1] + "), and " + system + " does not have it"
	}},
	{regexp.MustCompile(`(?i)You must install (?:or update )?\.NET`), func(_ []string, system string) string {
		return "It needs a .NET version that " + system + " does not have"
	}},
	{regexp.MustCompile(`(?i)execution cannot proceed because ([\w.-]{1,200}) was not found|program can't start because ([\w.-]{1,200}) is missing`), func(found []string, system string) string {
		return "It needs " + cmp.Or(found[1], found[2]) + ", and " + system + " does not have it"
	}},
}

// recognize finds the reason in the output of a program or a log, in words.
func recognize(text, system string) string {
	for _, one := range known {
		if found := one.pattern.FindStringSubmatch(text); found != nil {
			return one.words(found, system)
		}
	}
	return ""
}

// signals are how Linux ends a program that broke.
var signals = map[string]string{
	"SIGSEGV": "it used memory that does not belong to it",
	"SIGBUS":  "it used memory that is not there",
	"SIGABRT": "it noticed a serious error and stopped itself",
	"SIGFPE":  "it divided by zero",
	"SIGILL":  "it used an instruction this processor does not have",
	"SIGSYS":  "it asked the system for something that is not allowed",
}
