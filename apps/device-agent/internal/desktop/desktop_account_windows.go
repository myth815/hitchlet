package desktop

import (
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
	"unsafe"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
	"golang.org/x/sys/windows"
)

//go:embed desktop/managed-windows.ps1
var managedWindowsDesktop string

type windowsDesktopRequest struct {
	Action    string         `json:"action"`
	Directory string         `json:"directory,omitempty"`
	Account   desktopAccount `json:"account,omitempty"`
	Password  string         `json:"password,omitempty"`
}

func runManagedWindowsDesktop(ctx context.Context, request windowsDesktopRequest, receipt any) error {
	input, err := json.Marshal(request)
	if err != nil {
		return err
	}
	units := utf16.Encode([]rune(managedWindowsDesktop))
	program := make([]byte, 2*len(units))
	for index, unit := range units {
		binary.LittleEndian.PutUint16(program[2*index:], unit)
	}
	cmd := exec.CommandContext(ctx, service.WindowsPowerShell(), "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", base64.StdEncoding.EncodeToString(program))
	cmd.Stdin = strings.NewReader(string(input))
	out, err := cmd.Output()
	if err != nil {
		return err
	}
	if receipt != nil {
		return json.Unmarshal(out, receipt)
	}
	return nil
}

func localDesktopAccounts(ctx context.Context) (map[string]desktopAccount, error) {
	var accounts []struct {
		Name        string
		SID         string
		Description string
	}
	if err := runManagedWindowsDesktop(ctx, windowsDesktopRequest{Action: "list"}, &accounts); err != nil {
		return nil, err
	}
	users := make(map[string]desktopAccount)
	for _, a := range accounts {
		name := strings.ToLower(a.Name)
		if desktopUser.MatchString(name) {
			users[name] = markedDesktopAccount(name, a.SID, a.Description, "Hitchlet:")
		}
	}
	return users, nil
}

func createLocalDesktopAccount(ctx context.Context, account desktopAccount, password string) error {
	return runManagedWindowsDesktop(ctx, windowsDesktopRequest{Action: "create", Account: account, Password: password}, nil)
}

var querySession = windows.NewLazySystemDLL("wtsapi32.dll").NewProc("WTSQuerySessionInformationW")
var logoffDesktopSession = windows.NewLazySystemDLL("wtsapi32.dll").NewProc("WTSLogoffSession")

func desktopSessionString(session, field uint32) string {
	var value *uint16
	var size uint32
	ok, _, _ := querySession.Call(0, uintptr(session), uintptr(field), uintptr(unsafe.Pointer(&value)), uintptr(unsafe.Pointer(&size)))
	if ok == 0 || value == nil {
		return ""
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(value)))
	return windows.UTF16ToString(unsafe.Slice(value, int(size)/2))
}

func removeLocalDesktopAccount(ctx context.Context, account desktopAccount) error {
	var entries *windows.WTS_SESSION_INFO
	var count uint32
	if err := windows.WTSEnumerateSessions(0, 0, 1, &entries, &count); err != nil {
		return err
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(entries)))
	hostname, err := os.Hostname()
	if err != nil {
		return err
	}
	for _, session := range unsafe.Slice(entries, int(count)) {
		if strings.EqualFold(desktopSessionString(session.SessionID, 5), account.Username) &&
			strings.EqualFold(desktopSessionString(session.SessionID, 7), hostname) {
			if ok, _, err := logoffDesktopSession.Call(0, uintptr(session.SessionID), 1); ok == 0 {
				return err
			}
		}
	}
	return runManagedWindowsDesktop(ctx, windowsDesktopRequest{Action: "remove", Account: account}, nil)
}

func restoreManagedDesktop(ctx context.Context, directory string) error {
	return runManagedWindowsDesktop(ctx, windowsDesktopRequest{Action: "restore", Directory: directory}, nil)
}

func inspectUnboundDesktop(ctx context.Context) desktopReceipt {
	var result desktopReceipt
	if err := runManagedWindowsDesktop(ctx, windowsDesktopRequest{Action: "inspect"}, &result); err != nil {
		return desktopReceipt{State: "unavailable"}
	}
	return result
}

func enableBoundDesktop(ctx context.Context, directory string, request desktopRequest) desktopReceipt {
	var result desktopReceipt
	if err := runManagedWindowsDesktop(ctx, windowsDesktopRequest{
		Action: "enable", Directory: directory, Account: request.Account, Password: request.Password,
	}, &result); err != nil {
		return desktopReceipt{State: "unavailable"}
	}
	if result.State != "ready" {
		return result
	}
	// The service can report Running before the RDP listener accepts connections.
	ready, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	interval := time.NewTicker(200 * time.Millisecond)
	defer interval.Stop()
	dialer := net.Dialer{Timeout: time.Second}
	address := net.JoinHostPort("127.0.0.1", strconv.Itoa(result.Port))
	for {
		if conn, err := dialer.DialContext(ready, "tcp", address); err == nil {
			conn.Close()
			return result
		}
		select {
		case <-ready.Done():
			return desktopReceipt{State: "unavailable", Reason: "desktop_unreachable"}
		case <-interval.C:
		}
	}
}
