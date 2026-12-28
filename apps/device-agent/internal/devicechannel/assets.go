package devicechannel

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

var assetDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)

type assetRequest struct {
	Digest string `json:"digest"`
	Bytes  int64  `json:"bytes"`
}

func (client Client) RegisterAssets(ctx context.Context, commands map[string]CommandHandler) {
	if client.assetDirectory == "" {
		return
	}
	commands["device.asset"] = func(_ context.Context, raw json.RawMessage) error {
		var command struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &command); err != nil {
			return err
		}
		// Failures close just this stream, allowing the operation to retry.
		go func() { _ = client.receiveAsset(ctx, command.ID) }()
		return nil
	}
}

func (client Client) receiveAsset(ctx context.Context, id string) error {
	socket, err := client.dial(ctx, streamPath(id))
	if err != nil {
		return err
	}
	defer socket.Close()
	stop := context.AfterFunc(ctx, func() { socket.Close() })
	defer stop()
	socket.SetReadLimit(4096)
	socket.SetReadDeadline(time.Now().Add(15 * time.Second))
	kind, header, err := socket.ReadMessage()
	if err != nil {
		return err
	}
	var request assetRequest
	if kind != websocket.BinaryMessage || json.Unmarshal(header, &request) != nil || !assetDigest.MatchString(request.Digest) || request.Bytes < 1 {
		return errors.New("invalid device asset")
	}
	path := filepath.Join(client.assetDirectory, request.Digest)
	if assetMatches(path, request) {
		return socket.WriteMessage(websocket.BinaryMessage, []byte("cached"))
	}
	if err := socket.WriteMessage(websocket.BinaryMessage, []byte("send")); err != nil {
		return err
	}
	socket.SetReadLimit(1024 * 1024)
	err = service.WriteInstalledFile(path, 0600, func(file io.Writer) error {
		hash := sha256.New()
		destination := io.MultiWriter(file, hash)
		remaining := request.Bytes
		for remaining > 0 {
			socket.SetReadDeadline(time.Now().Add(30 * time.Second))
			kind, reader, err := socket.NextReader()
			if err != nil {
				return err
			}
			if kind != websocket.BinaryMessage {
				return errors.New("expected binary asset data")
			}
			n, err := io.Copy(destination, reader)
			if err != nil {
				return err
			}
			if n == 0 || n > remaining {
				return errors.New("invalid asset size")
			}
			remaining -= n
		}
		if hex.EncodeToString(hash.Sum(nil)) != request.Digest {
			return errors.New("asset checksum mismatch")
		}
		return nil
	})
	if err != nil {
		return err
	}
	return socket.WriteMessage(websocket.BinaryMessage, []byte("stored"))
}

func assetMatches(path string, request assetRequest) bool {
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	hash := sha256.New()
	n, err := io.Copy(hash, file)
	return err == nil && n == request.Bytes && hex.EncodeToString(hash.Sum(nil)) == request.Digest
}

func (client Client) openStagedAsset(route string) (io.ReadCloser, error) {
	parts := strings.Split(route, "/")
	digest := parts[len(parts)-1]
	if strings.HasPrefix(route, "/join/vm-engine-assets/") {
		digest = parts[len(parts)-2]
	}
	if !assetDigest.MatchString(digest) {
		return nil, errors.New("invalid device asset digest")
	}
	return os.Open(filepath.Join(client.assetDirectory, digest))
}
