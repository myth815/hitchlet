package power

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"regexp"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"github.com/hitchlet/hitchlet/device-agent/internal/host"
)

const devicePowerCommand = "device.power"

var relayID = regexp.MustCompile(`^[a-f0-9-]{36}$`)

type powerAction string

const (
	powerShutdown powerAction = "shutdown"
	powerRestart  powerAction = "restart"
)

type powerRequest struct {
	RequireVacant bool        `json:"requireVacant,omitempty"`
	Action        powerAction `json:"action"`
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

func decodeDevicePower(data []byte) (powerRequest, error) {
	var request powerRequest
	if err := decodeDeviceRequest(data, &request); err != nil {
		return powerRequest{}, err
	}
	if request.Action != powerShutdown && request.Action != powerRestart {
		return powerRequest{}, errors.New("unsupported device power action")
	}
	return request, nil
}

// Register installs device.power, device.wol and device.miio command handlers on the connection.
func Register(client devicechannel.Client, commands map[string]devicechannel.CommandHandler) {
	commands[devicePowerCommand] = powerHandler(client, 256, submitPower)
	commands[deviceWolCommand] = powerHandler(client, 256, sendWakePacket)
	commands["device.miio"] = powerHandler(client, 4096, exchangeMiio)
}

func powerHandler(client devicechannel.Client, limit int64, handle func(context.Context, []byte) (any, error)) devicechannel.CommandHandler {
	return func(session context.Context, raw json.RawMessage) error {
		var frame struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &frame); err != nil {
			return err
		}
		if !relayID.MatchString(frame.ID) {
			return errors.New("power command has an invalid ID")
		}
		go func() {
			ctx, cancel := context.WithTimeout(session, 12*time.Second)
			defer cancel()
			_ = client.Respond(ctx, frame.ID, limit, func(data []byte) (any, error) { return handle(ctx, data) })
		}()
		return nil
	}
}

func submitPower(ctx context.Context, data []byte) (any, error) {
	request, err := decodeDevicePower(data)
	action := request.Action
	if err != nil {
		return nil, err
	}
	receipt := struct {
		Action powerAction `json:"action"`
		State  string      `json:"state"`
	}{action, "accepted"}
	if err := executeDevicePower(ctx, request, host.InteractivePresence, scheduleDevicePower); err != nil {
		log.Printf("Device power %s rejected by OS: %v", action, err)
		receipt.State = "rejected"
	} else {
		log.Printf("Device power %s accepted", action)
	}
	return receipt, nil
}

// Check immediately before committing the native power request.
func executeDevicePower(ctx context.Context, request powerRequest, observe func(context.Context) string, submit func(context.Context, powerAction) error) error {
	if request.RequireVacant && observe(ctx) != "absent" {
		return errors.New("interactive session not ruled out")
	}
	return submit(ctx, request.Action)
}
