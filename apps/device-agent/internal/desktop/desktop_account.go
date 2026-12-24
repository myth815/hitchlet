package desktop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const accountMarkerPrefix = "Hitchlet-managed-"

// ErrCleanupPending reports a revoked managed desktop account that still needs administrator cleanup.
var ErrCleanupPending = errors.New("desktop access revoked, local desktop account is pending removal")

type desktopAccountState struct {
	Account desktopAccount `json:"account"`
	Port    int            `json:"port,omitempty"`
}

func desktopAccountPath(directory string) string {
	return filepath.Join(directory, "desktop-account.json")
}

func readDesktopAccount(directory string) (desktopAccountState, error) {
	var state desktopAccountState
	data, err := os.ReadFile(desktopAccountPath(directory))
	if err != nil {
		return state, err
	}
	if err := decodeDeviceRequest(data, &state); err != nil {
		return state, err
	}
	a := state.Account
	if a.Platform != Platform || !desktopUser.MatchString(a.Username) ||
		!relayID.MatchString(a.Marker) || (a.Principal != "" && !desktopPrincipal.MatchString(a.Principal)) ||
		state.Port < 0 || state.Port > 65535 || (state.Port != 0 && a.Principal == "") {
		return state, errors.New("invalid desktop account record")
	}
	return state, nil
}

func saveDesktopAccount(directory string, state desktopAccountState) error {
	return service.WriteInstalledFile(desktopAccountPath(directory), 0600, func(w io.Writer) error {
		return json.NewEncoder(w).Encode(state)
	})
}

func chooseDesktopAccount(users map[string]desktopAccount, identity string) (desktopAccount, error) {
	for _, user := range users {
		if relayID.MatchString(user.Marker) {
			return desktopAccount{}, errors.New("local desktop account requires cleanup")
		}
	}
	for n := 1; ; n++ {
		name := "hitchlet"
		if n > 1 {
			name += "-" + strconv.Itoa(n)
		}
		if _, used := users[name]; !used {
			return desktopAccount{Username: name, Platform: Platform, Marker: identity}, nil
		}
	}
}

func sameDesktopAccount(actual, expected desktopAccount) bool {
	return actual == expected && actual.Principal != ""
}

func ensureDesktopAccount(ctx context.Context, directory, identity, password string) (desktopAccountState, error) {
	state, err := readDesktopAccount(directory)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return state, err
	}
	users, err := localDesktopAccounts(ctx)
	if err != nil {
		return state, err
	}
	if state.Account.Username == "" {
		state.Account, err = chooseDesktopAccount(users, identity)
		if err != nil {
			return state, err
		}
		if err := saveDesktopAccount(directory, state); err != nil {
			return state, err
		}
	}
	if state.Account.Marker != identity {
		return state, errors.New("desktop account belongs to another device")
	}
	account := state.Account
	actual, exists := users[account.Username]
	if account.Principal != "" {
		if !sameDesktopAccount(actual, account) {
			return state, errors.New("desktop account identity changed")
		}
		return state, nil
	}
	if !exists {
		if err := createLocalDesktopAccount(ctx, account, password); err != nil {
			return state, err
		}
		users, err = localDesktopAccounts(ctx)
		if err != nil {
			return state, err
		}
		actual = users[account.Username]
	}
	if actual.Marker != account.Marker || !desktopPrincipal.MatchString(actual.Principal) {
		return state, errors.New("desktop account creation could not be verified")
	}
	state.Account = actual
	return state, saveDesktopAccount(directory, state)
}

// RemoveManagedDesktopAccount removes the current device's managed local account and ownership record.
func RemoveManagedDesktopAccount(ctx context.Context, directory, identity string) error {
	state, err := readDesktopAccount(directory)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if state.Account.Marker != identity {
		return errors.New("desktop account belongs to another device")
	}
	users, err := localDesktopAccounts(ctx)
	if err != nil {
		return err
	}
	account, exists := users[state.Account.Username]
	if exists {
		if account.Marker != state.Account.Marker ||
			(state.Account.Principal != "" && !sameDesktopAccount(account, state.Account)) {
			return fmt.Errorf("desktop account %s changed", state.Account.Username)
		}
		if err := removeLocalDesktopAccount(ctx, account); err != nil {
			return err
		}
	}
	if err := restoreManagedDesktop(ctx, directory); err != nil {
		return err
	}
	return service.RemoveFile(desktopAccountPath(directory))
}

// A retired Mac can retain an ownership record after its access is withdrawn.
// Once an administrator deletes the old user, the next install clears it.
func ReconcileRetiredDesktopAccount(ctx context.Context, directory string) error {
	state, err := readDesktopAccount(directory)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	users, err := localDesktopAccounts(ctx)
	if err != nil {
		return err
	}
	if account, found := users[state.Account.Username]; found {
		if account.Marker != state.Account.Marker ||
			(state.Account.Principal != "" && !sameDesktopAccount(account, state.Account)) {
			return fmt.Errorf("desktop account %s changed ownership", state.Account.Username)
		}
		return fmt.Errorf("%w: %s", ErrCleanupPending, state.Account.Username)
	}
	return service.RemoveFile(desktopAccountPath(directory))
}

func markedDesktopAccount(name, principal, description, prefix string) desktopAccount {
	marker := strings.TrimPrefix(description, prefix)
	if !strings.HasPrefix(description, prefix) || !relayID.MatchString(marker) {
		marker = ""
	}
	return desktopAccount{Username: strings.ToLower(name), Platform: Platform, Principal: principal, Marker: marker}
}
