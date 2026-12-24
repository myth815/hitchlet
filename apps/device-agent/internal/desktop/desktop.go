package desktop

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"regexp"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

const desktopCommand = "device.desktop"
const managedDesktopCommand = "device.desktop.managed"
const desktopRelayCommand = "device.desktop.relay"

var desktopPacks = []string{"basic", "lxqt", "xfce", "mate", "cinnamon", "plasma", "gnome"}

var (
	desktopUser      = regexp.MustCompile(`^hitchlet(?:-[2-9][0-9]*|-1[0-9]+)?$`)
	desktopPrincipal = regexp.MustCompile(`^[A-Za-z0-9-]{1,96}$`)
	desktopPassword  = regexp.MustCompile(`^[A-Za-z0-9_!\-]{8,64}$`)
	relayID          = regexp.MustCompile(`^[a-f0-9-]{36}$`)
)

type desktopAccount struct {
	Username  string `json:"username"`
	Platform  string `json:"platform"`
	Principal string `json:"principal"`
	Marker    string `json:"marker"`
}

type desktopRequest struct {
	Action   string         `json:"action"`
	Account  desktopAccount `json:"account,omitempty"`
	Password string         `json:"password,omitempty"`
	Desktop  string         `json:"desktop,omitempty"`
}

type desktopReceipt struct {
	State    string          `json:"state"`
	Port     int             `json:"port,omitempty"`
	Reason   string          `json:"reason,omitempty"`
	Desktop  string          `json:"desktop,omitempty"`
	Desktops []string        `json:"desktops,omitempty"`
	Account  *desktopAccount `json:"account,omitempty"`
}

func decodeDeviceRequest(data []byte, request any) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(request); err != nil {
		return err
	}
	if decoder.Decode(new(any)) != io.EOF {
		return errors.New("invalid power request")
	}
	return nil
}

func decodeDesktopRequest(data []byte) (desktopRequest, error) {
	var request desktopRequest
	if err := decodeDeviceRequest(data, &request); err != nil {
		return request, err
	}
	account := request.Account
	if account.Platform != Platform || len(account.Username) > 20 ||
		!desktopUser.MatchString(account.Username) || !desktopPrincipal.MatchString(account.Principal) ||
		!relayID.MatchString(account.Marker) {
		return request, errors.New("invalid desktop account")
	}
	switch request.Action {
	case "inspect":
		if request.Password == "" && request.Desktop == "" {
			return request, nil
		}
	case "disable":
		if Platform == "linux" && request.Password == "" && slices.Contains(desktopPacks, request.Desktop) {
			return request, nil
		}
	case "enable":
		if desktopPassword.MatchString(request.Password) &&
			(Platform != "linux" || len(request.Password) == 8) &&
			(request.Desktop == "" || (Platform == "linux" && slices.Contains(desktopPacks, request.Desktop))) {
			return request, nil
		}
	}
	return request, errors.New("invalid desktop operation")
}

func Register(client devicechannel.Client, commands map[string]devicechannel.CommandHandler, setup *sync.Mutex, directory, identity string) {
	commands[desktopCommand] = func(session context.Context, raw json.RawMessage) error {
		var frame struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &frame); err != nil || !relayID.MatchString(frame.ID) {
			return errors.New("invalid desktop command ID")
		}
		go func() {
			ctx, cancel := context.WithTimeout(session, 225*time.Second)
			defer cancel()
			_ = client.Respond(ctx, frame.ID, 1024, func(data []byte) (any, error) {
				request, err := decodeDesktopRequest(data)
				if err != nil {
					return nil, err
				}
				if request.Action == "inspect" {
					return inspectDesktop(ctx, request.Account), nil
				}
				setup.Lock()
				defer setup.Unlock()
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				if request.Action == "disable" {
					return disableDesktop(ctx, request), nil
				}
				return enableDesktop(ctx, request), nil
			})
		}()
		return nil
	}

	commands[managedDesktopCommand] = func(session context.Context, raw json.RawMessage) error {
		var frame struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &frame); err != nil || !relayID.MatchString(frame.ID) {
			return errors.New("invalid managed desktop command ID")
		}
		go func() {
			ctx, cancel := context.WithTimeout(session, 225*time.Second)
			defer cancel()
			_ = client.Respond(ctx, frame.ID, 1024, func(data []byte) (any, error) {
				request, err := decodeManagedDesktopRequest(data)
				if err != nil {
					return nil, err
				}
				setup.Lock()
				defer setup.Unlock()
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				return managedDesktop(ctx, directory, identity, request), nil
			})
		}()
		return nil
	}
	commands[desktopRelayCommand] = func(session context.Context, raw json.RawMessage) error {
		var frame struct {
			ID   string `json:"id"`
			Port int    `json:"port"`
		}
		if err := json.Unmarshal(raw, &frame); err != nil || !relayID.MatchString(frame.ID) || frame.Port < 1 || frame.Port > 65535 {
			return errors.New("invalid desktop relay")
		}
		go func() {
			state, err := readDesktopAccount(directory)
			if err != nil || state.Account.Marker != identity || state.Port != frame.Port {
				return
			}
			setup, cancel := context.WithTimeout(session, 5*time.Second)
			defer cancel()
			var dialer net.Dialer
			local, err := dialer.DialContext(setup, "tcp", "127.0.0.1:"+strconv.Itoa(state.Port))
			if err == nil {
				_ = client.Relay(session, setup, frame.ID, local)
			}
		}()
		return nil
	}
}

func decodeManagedDesktopRequest(data []byte) (desktopRequest, error) {
	var request desktopRequest
	if err := decodeDeviceRequest(data, &request); err != nil {
		return request, err
	}
	if request.Account != (desktopAccount{}) {
		return request, errors.New("managed desktop uses the device's own account")
	}
	switch request.Action {
	case "inspect":
		if request.Password == "" && request.Desktop == "" {
			return request, nil
		}
	case "disable":
		if Platform == "linux" && request.Password == "" && slices.Contains(desktopPacks, request.Desktop) {
			return request, nil
		}
	case "enable":
		if desktopPassword.MatchString(request.Password) &&
			(Platform != "linux" || len(request.Password) == 8) &&
			(request.Desktop == "" || (Platform == "linux" && slices.Contains(desktopPacks, request.Desktop))) {
			return request, nil
		}
	}
	return request, errors.New("invalid managed desktop operation")
}

func managedDesktop(ctx context.Context, directory, identity string, request desktopRequest) desktopReceipt {
	unavailable := desktopReceipt{State: "unavailable", Reason: "account_unavailable"}
	state, err := readDesktopAccount(directory)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return unavailable
	}
	if state.Account.Marker != "" && state.Account.Marker != identity {
		return unavailable
	}
	if request.Action == "inspect" {
		if state.Port == 0 {
			return inspectUnboundDesktop(ctx)
		}
		result := inspectDesktop(ctx, state.Account)
		if result.State == "ready" {
			result.Account = &state.Account
		}
		return result
	}
	if request.Action == "disable" {
		if state.Account.Principal == "" {
			return inspectUnboundDesktop(ctx)
		}
		request.Account = state.Account
		result := disableDesktop(ctx, request)
		if result.State == "available" {
			state.Port = 0
			if err := saveDesktopAccount(directory, state); err != nil {
				return unavailable
			}
		}
		return result
	}
	options := inspectUnboundDesktop(ctx)
	if options.State != "available" {
		return options
	}
	state, err = ensureDesktopAccount(ctx, directory, identity, request.Password)
	if err != nil {
		return unavailable
	}
	request.Account = state.Account
	result := enableBoundDesktop(ctx, directory, request)
	if result.State == "ready" {
		state.Port = result.Port
		if err := saveDesktopAccount(directory, state); err != nil {
			return unavailable
		}
		result.Account = &state.Account
	}
	return result
}
