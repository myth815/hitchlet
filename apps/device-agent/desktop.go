package main

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"sync"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

const desktopCommand = "device.desktop"

var desktopPacks = []string{"basic", "lxqt", "xfce", "mate", "cinnamon", "plasma", "gnome"}

var (
	desktopUser      = regexp.MustCompile(`^hitchlet(?:-[2-9][0-9]*|-1[0-9]+)?$`)
	desktopPrincipal = regexp.MustCompile(`^[A-Za-z0-9-]{1,96}$`)
	desktopPassword  = regexp.MustCompile(`^[A-Za-z0-9_!\-]{8,64}$`)
)

type desktopAccount struct {
	Username  string `json:"username"`
	Platform  string `json:"platform"`
	Principal string `json:"principal"`
	Marker    string `json:"marker"`
}

type desktopRequest struct {
	Action   string         `json:"action"`
	Account  desktopAccount `json:"account"`
	Password string         `json:"password,omitempty"`
	Desktop  string         `json:"desktop,omitempty"`
}

type desktopReceipt struct {
	State    string   `json:"state"`
	Port     int      `json:"port,omitempty"`
	Reason   string   `json:"reason,omitempty"`
	Desktop  string   `json:"desktop,omitempty"`
	Desktops []string `json:"desktops,omitempty"`
}

func decodeDesktopRequest(data []byte) (desktopRequest, error) {
	var request desktopRequest
	if err := decodeDeviceRequest(data, &request); err != nil {
		return request, err
	}
	account := request.Account
	if account.Platform != desktopPlatform || len(account.Username) > 20 ||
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
		if desktopPlatform == "linux" && request.Password == "" && slices.Contains(desktopPacks, request.Desktop) {
			return request, nil
		}
	case "enable":
		if desktopPassword.MatchString(request.Password) &&
			(desktopPlatform != "linux" || len(request.Password) == 8) &&
			(request.Desktop == "" || (desktopPlatform == "linux" && slices.Contains(desktopPacks, request.Desktop))) {
			return request, nil
		}
	}
	return request, errors.New("invalid desktop operation")
}

func registerDesktop(client devicechannel.Client, commands map[string]deviceCommandHandler, setup *sync.Mutex) {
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
}
