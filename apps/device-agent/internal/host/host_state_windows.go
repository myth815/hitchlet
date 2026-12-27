package host

import (
	"context"
	"strings"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
	"golang.org/x/sys/windows"
)

// Windows can retain the same boot environment GUID across restarts. Use the
// OS boot time collected before hello, and share the result with profile reports.
var windowsBootID atomic.Pointer[string]

func systemBootID() string {
	if id := windowsBootID.Load(); id != nil {
		return *id
	}
	// A standalone profile command has no preceding device hello.
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	bootedAt, err := commandOutput(ctx, service.WindowsPowerShell(), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
		"$ErrorActionPreference = 'Stop'; (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')")
	if err != nil || bootedAt == "" {
		return ""
	}
	id := bootIdentityFromTime(bootedAt)
	windowsBootID.CompareAndSwap(nil, &id)
	return *windowsBootID.Load()
}

var querySession = windows.NewLazySystemDLL("wtsapi32.dll").NewProc("WTSQuerySessionInformationW")

func interactivePresence(ctx context.Context) string {
	var entries *windows.WTS_SESSION_INFO
	var count uint32
	if windows.WTSEnumerateSessions(0, 0, 1, &entries, &count) != nil {
		return "unknown"
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(entries)))
	for _, s := range unsafe.Slice(entries, int(count)) {
		if s.SessionID == 0 || s.State == 6 {
			continue
		} // services or listener
		var name *uint16
		var size uint32
		ok, _, _ := querySession.Call(0, uintptr(s.SessionID), 5, uintptr(unsafe.Pointer(&name)), uintptr(unsafe.Pointer(&size)))
		if ok == 0 || name == nil {
			return "unknown"
		}
		loggedIn := size > 2 && *name != 0
		windows.WTSFreeMemory(uintptr(unsafe.Pointer(name)))
		if loggedIn {
			return "present"
		} // includes disconnected and locked sessions
	}
	// OpenSSH uses a terminal host in session zero, outside WTS desktop sessions.
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return "unknown"
	}
	defer windows.CloseHandle(snap)
	var p windows.ProcessEntry32
	p.Size = uint32(unsafe.Sizeof(p))
	for err = windows.Process32First(snap, &p); err == nil; err = windows.Process32Next(snap, &p) {
		if ctx.Err() != nil {
			return "unknown"
		}
		if strings.EqualFold(windows.UTF16ToString(p.ExeFile[:]), "ssh-shellhost.exe") {
			return "present"
		}
	}
	if err != windows.ERROR_NO_MORE_FILES {
		return "unknown"
	}
	return "absent"
}
