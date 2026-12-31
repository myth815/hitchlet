package devicechannel

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"time"

	"github.com/gorilla/websocket"
)

const (
	archiveChunkBytes  = 4 * 1024 * 1024
	archiveFrameBytes  = 64 * 1024
	archiveDetailLimit = 1024
	archiveMaxSize     = 1<<53 - 1
)

var (
	archiveDigest      = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
	errArchiveRejected = errors.New("Controller rejected the archive upload")
	errArchiveRetry    = errors.New("Archive upload temporarily unavailable")
	errArchiveSource   = errors.New("Archive source could not supply its declared bytes")
	errArchiveReceipt  = errors.New("Invalid archive upload receipt")
)

// ArchiveUpload is sent by an authorized Controller job. The caller supplies
// the already opened immutable local data for that job.
type ArchiveUpload struct {
	ServiceID string `json:"serviceId"`
	TaskID    string `json:"taskId"`
	Digest    string `json:"digest"`
	Bytes     int64  `json:"bytes"`
}

type archiveReply struct {
	State  string `json:"state"`
	Offset *int64 `json:"offset"`
}

// UploadArchive sends one blob over the enrolled Controller's service stream.
// A fresh stream starts at the Controller's confirmed offset. After a control
// reconnect the job supplies a fresh binding and invokes this method again.
func (client Client) UploadArchive(ctx context.Context, upload ArchiveUpload, source io.ReaderAt) error {
	if upload.ServiceID == "" || upload.TaskID == "" || !archiveDigest.MatchString(upload.Digest) ||
		upload.Bytes < 0 || upload.Bytes > archiveMaxSize || source == nil {
		return errors.New("Invalid archive upload descriptor")
	}
	descriptor, err := json.Marshal(struct {
		TaskID string `json:"taskId"`
		Digest string `json:"digest"`
		Bytes  int64  `json:"bytes"`
	}{TaskID: upload.TaskID, Digest: upload.Digest, Bytes: upload.Bytes})
	if err != nil {
		return err
	}
	if len(descriptor) > archiveDetailLimit {
		return errors.New("Invalid archive upload descriptor")
	}
	frame := binary.BigEndian.AppendUint16(nil, uint16(len(descriptor)))
	frame = append(frame, descriptor...)

	for attempt := 0; attempt < 3; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		err = client.withServiceStream(ctx, upload.ServiceID, func(ctx context.Context, socket *websocket.Conn) error {
			return sendArchive(ctx, socket, frame, upload.Bytes, source)
		})
		if canceled := ctx.Err(); canceled != nil {
			return canceled
		}
		if err == nil || errors.Is(err, errServiceRejected) || errors.Is(err, errArchiveRejected) ||
			errors.Is(err, errArchiveSource) || errors.Is(err, errArchiveReceipt) || errors.Is(err, context.Canceled) {
			return err
		}
		if attempt < 2 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(attempt+1) * 100 * time.Millisecond):
			}
		}
	}
	return fmt.Errorf("Archive upload interrupted: %w", err)
}

func sendArchive(ctx context.Context, socket *websocket.Conn, descriptor []byte, total int64, source io.ReaderAt) error {
	stop := context.AfterFunc(ctx, func() { _ = socket.Close() })
	defer stop()
	socket.SetReadLimit(archiveDetailLimit)
	if err := writeArchive(socket, descriptor); err != nil {
		return err
	}
	reply, err := readArchiveReply(socket, total)
	if err != nil || reply.State == "stored" {
		return err
	}
	offset := *reply.Offset
	buffer := make([]byte, min(archiveChunkBytes, total-offset))
	for offset < total {
		if err := ctx.Err(); err != nil {
			return err
		}
		chunk := buffer[:min(int64(len(buffer)), total-offset)]
		n, readErr := source.ReadAt(chunk, offset)
		if n != len(chunk) || (readErr != nil && !errors.Is(readErr, io.EOF)) {
			return errArchiveSource
		}
		if err := writeArchiveChunk(socket, offset, chunk); err != nil {
			return err
		}
		offset += int64(len(chunk))
		reply, err := readArchiveReply(socket, total)
		if err != nil {
			return err
		}
		if reply.State != "ready" || *reply.Offset != offset {
			return errArchiveReceipt
		}
	}
	if err := writeArchiveChunk(socket, offset, nil); err != nil {
		return err
	}
	reply, err = readArchiveReply(socket, total)
	if err != nil {
		return err
	}
	if reply.State != "stored" {
		return errArchiveReceipt
	}
	return nil
}

func writeArchiveChunk(socket *websocket.Conn, offset int64, chunk []byte) error {
	var header [12]byte
	binary.BigEndian.PutUint64(header[:8], uint64(offset))
	binary.BigEndian.PutUint32(header[8:], uint32(len(chunk)))
	if err := writeArchive(socket, header[:]); err != nil {
		return err
	}
	for len(chunk) > 0 {
		size := min(len(chunk), archiveFrameBytes)
		if err := writeArchive(socket, chunk[:size]); err != nil {
			return err
		}
		chunk = chunk[size:]
	}
	return nil
}

func writeArchive(socket *websocket.Conn, data []byte) error {
	if err := socket.SetWriteDeadline(time.Now().Add(30 * time.Second)); err != nil {
		return err
	}
	return socket.WriteMessage(websocket.BinaryMessage, data)
}

func readArchiveReply(socket *websocket.Conn, total int64) (archiveReply, error) {
	if err := socket.SetReadDeadline(time.Now().Add(120 * time.Second)); err != nil {
		return archiveReply{}, err
	}
	kind, data, err := socket.ReadMessage()
	if err != nil {
		return archiveReply{}, err
	}
	var reply archiveReply
	if kind != websocket.BinaryMessage || json.Unmarshal(data, &reply) != nil {
		return archiveReply{}, errArchiveReceipt
	}
	switch reply.State {
	case "ready", "stored":
		if reply.Offset != nil && *reply.Offset >= 0 && *reply.Offset <= total &&
			(reply.State != "stored" || *reply.Offset == total) {
			return reply, nil
		}
	case "rejected":
		return archiveReply{}, errArchiveRejected
	case "retry":
		return archiveReply{}, errArchiveRetry
	}
	return archiveReply{}, errArchiveReceipt
}
