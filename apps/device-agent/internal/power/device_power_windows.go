package power

import (
	"context"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

var initiateSystemShutdown = windows.NewLazySystemDLL("advapi32.dll").NewProc("InitiateSystemShutdownExW")
var powerPrivilege sync.Mutex

func scheduleDevicePower(ctx context.Context, action powerAction) error {
	powerPrivilege.Lock()
	defer powerPrivilege.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}

	var token windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_QUERY|windows.TOKEN_ADJUST_PRIVILEGES, &token); err != nil {
		return err
	}
	defer token.Close()
	name, _ := windows.UTF16PtrFromString("SeShutdownPrivilege")
	var luid windows.LUID
	if err := windows.LookupPrivilegeValue(nil, name, &luid); err != nil {
		return err
	}
	enable := windows.Tokenprivileges{
		PrivilegeCount: 1,
		Privileges:     [1]windows.LUIDAndAttributes{{Luid: luid, Attributes: windows.SE_PRIVILEGE_ENABLED}},
	}
	var previous windows.Tokenprivileges
	var size uint32
	if err := windows.AdjustTokenPrivileges(token, false, &enable, uint32(unsafe.Sizeof(previous)), &previous, &size); err != nil {
		return err
	}
	defer windows.AdjustTokenPrivileges(token, false, &previous, 0, nil, nil)

	// Allow applications to shut down normally.
	message, _ := windows.UTF16PtrFromString("Hitchlet device maintenance")
	var reboot uintptr
	if action == powerRestart {
		reboot = 1
	}
	const plannedMaintenance = 0x80040001
	ok, _, err := initiateSystemShutdown.Call(0, uintptr(unsafe.Pointer(message)), 0, 0, reboot, plannedMaintenance)
	if ok == 0 {
		return err
	}
	return nil
}
