package vm

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

func newContentRequestID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("cannot allocate VM content request")
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func (vm *deviceVMRuntime) contentHandler(client devicechannel.Client, commands map[string]devicechannel.CommandHandler) {
	if (vm.backend != "tart" && vm.backend != "hyperv") || !client.UsesManagementTLS() {
		return
	}
	handler := func(session context.Context, raw json.RawMessage) error {
		var command struct {
			ID string `json:"id"`
		}
		if json.Unmarshal(raw, &command) != nil || !relayID.MatchString(command.ID) {
			return errors.New("invalid VM content command")
		}
		go func() { _ = client.RespondFramed(session, command.ID, vmRequestBytes, vm.serveRetainedContent) }()
		return nil
	}
	commands[vm.backend+".content"] = handler
	commands[vm.backend+".content.query"] = handler
}
func (vm *deviceVMRuntime) serveRetainedContent(ctx context.Context, raw []byte, send func(byte, []byte) error) error {
	var outer struct {
		NativeRuntimeNamespaceID string          `json:"nativeRuntimeNamespaceId"`
		Request                  json.RawMessage `json:"request"`
		Query                    json.RawMessage `json:"query,omitempty"`
	}
	var selection struct {
		ReadID string `json:"readId"`
	}
	if json.Unmarshal(raw, &outer) != nil || !relayID.MatchString(outer.NativeRuntimeNamespaceID) || json.Unmarshal(outer.Request, &selection) != nil || !relayID.MatchString(selection.ReadID) {
		return errors.New("invalid retained content selection")
	}
	worker, err := vm.localWorker()
	if err != nil {
		return err
	}
	exchange := func(ctx context.Context, kind string) (vmPipeReceipt, error) {
		var input []byte
		var err error
		if kind == "open" {
			args := map[string]any{"kind": kind, "selection": outer.Request}
			if len(outer.Query) > 0 {
				args["query"] = outer.Query
			}
			input, err = json.Marshal(args)
		} else {
			input, err = json.Marshal(map[string]string{"kind": kind, "readId": selection.ReadID})
		}
		if err != nil {
			return vmPipeReceipt{}, err
		}
		return worker.exchange(ctx, vmPipeRequest{ID: newContentRequestID(), Operation: "content", NativeRuntimeNamespaceID: outer.NativeRuntimeNamespaceID, Request: input})
	}
	finish := func() bool {
		cleanup, cancel := context.WithTimeout(vm.serviceContext, 45*time.Second)
		defer cancel()
		result, err := exchange(cleanup, "close")
		var receipt struct {
			Closed bool `json:"closed"`
		}
		return err == nil && result.Status == 200 && json.Unmarshal(result.Body, &receipt) == nil && receipt.Closed
	}
	closed := false
	defer func() {
		if !closed {
			_ = finish()
		}
	}()
	// A mount that began before a Controller disconnected is awaited, then explicitly closed.
	opening, cancel := context.WithTimeout(vm.serviceContext, 60*time.Second)
	first, err := exchange(opening, "open")
	cancel()
	if err != nil {
		return err
	}
	if first.Status == 200 {
		var receipt struct {
			ReadID string `json:"readId"`
		}
		if json.Unmarshal(first.Body, &receipt) != nil || receipt.ReadID != selection.ReadID {
			return errors.New("retained content opening identity changed")
		}
	}
	metadata := map[string]any{"status": first.Status}
	if len(outer.Query) > 0 {
		var body struct {
			Metadata json.RawMessage `json:"metadata"`
			Size     *int64          `json:"size"`
		}
		if json.Unmarshal(first.Body, &body) == nil {
			if len(body.Metadata) > 0 {
				metadata["metadata"] = body.Metadata
			}
			if body.Size != nil {
				metadata["size"] = *body.Size
			}
		}
	}
	initial, _ := json.Marshal(metadata)
	if err = send(0, initial); err != nil {
		return err
	}
	ok := first.Status == 200
	for ok && ctx.Err() == nil {
		result, readErr := exchange(ctx, "read")
		if readErr != nil || result.Status != 200 {
			ok = false
			break
		}
		var body struct {
			Done bool   `json:"done"`
			Data string `json:"data"`
		}
		if json.Unmarshal(result.Body, &body) != nil {
			ok = false
			break
		}
		if body.Done {
			if body.Data != "" {
				ok = false
			}
			break
		}
		data, decodeErr := base64.StdEncoding.DecodeString(body.Data)
		if decodeErr != nil || len(data) == 0 || len(data) > 256*1024 {
			ok = false
			break
		}
		if err = send(1, data); err != nil {
			ok = false
			break
		}
	}
	closed = finish()
	terminal, _ := json.Marshal(map[string]bool{"closed": closed, "complete": ok && ctx.Err() == nil})
	if sendErr := send(2, terminal); sendErr != nil {
		return sendErr
	}
	if !closed {
		return errors.New("native retained content cleanup unconfirmed")
	}
	return nil
}
