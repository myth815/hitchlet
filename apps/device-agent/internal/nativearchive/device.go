package nativearchive

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

const (
	describeCommand = "archive.describe"
	uploadCommand   = "archive.upload"
)

// Resolve returns the package authorized by a native provider's current
// archive operation. The provider owns its handles and invalidates the package
// when that operation is cancelled or its immutable readback is superseded.
type Resolve func(context.Context, Request) (*Package, error)

type archiveCommand struct {
	Request Request                      `json:"request"`
	Object  *ObjectRef                   `json:"object,omitempty"`
	Upload  *devicechannel.ArchiveUpload `json:"upload,omitempty"`
}

type commandReceipt struct {
	Status      string       `json:"status"`
	Request     *Request     `json:"request,omitempty"`
	Description *Description `json:"description,omitempty"`
}

// Register attaches operation-bound source commands to the provider's device
// session. The provider supplies the same Resolve for describe and upload.
func Register(client devicechannel.Client, commands map[string]devicechannel.CommandHandler, resolve Resolve) {
	for _, action := range []string{describeCommand, uploadCommand} {
		commands[action] = func(session context.Context, raw json.RawMessage) error {
			var command struct {
				ID string `json:"id"`
			}
			if json.Unmarshal(raw, &command) != nil || !opaqueID.MatchString(command.ID) {
				return errors.New("invalid native archive command ID")
			}
			go func() {
				_ = client.Respond(session, command.ID, 4096, func(body []byte) (any, error) {
					return serveCommand(session, client, resolve, action, body), nil
				})
			}()
			return nil
		}
	}
}

func serveCommand(ctx context.Context, client devicechannel.Client, resolve Resolve, action string, body []byte) commandReceipt {
	rejected := commandReceipt{Status: "rejected"}
	var input archiveCommand
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF || !input.Request.valid() {
		return rejected
	}
	if action == uploadCommand {
		ref, upload := input.Object, input.Upload
		if ref == nil || upload == nil || !opaqueID.MatchString(upload.ServiceID) ||
			upload.TaskID != input.Request.OperationID || upload.Digest != ref.Digest || upload.Bytes != ref.SizeBytes {
			return rejected
		}
	} else if input.Object != nil || input.Upload != nil {
		return rejected
	}
	pack, err := resolve(ctx, input.Request)
	if err != nil || pack == nil || pack.request != input.Request || pack.closed.Load() || ctx.Err() != nil {
		return rejected
	}
	if action == describeCommand {
		description := pack.Describe()
		return commandReceipt{Status: "described", Request: &input.Request, Description: &description}
	}
	err = pack.WithObject(ctx, *input.Object, func(reader io.ReaderAt) error {
		return client.UploadArchive(ctx, *input.Upload, reader)
	})
	if errors.Is(err, ErrUnknownObject) || errors.Is(err, ErrReplicaChanged) {
		return rejected
	}
	if err != nil {
		return commandReceipt{Status: "unconfirmed"}
	}
	return commandReceipt{Status: "uploaded", Request: &input.Request}
}
