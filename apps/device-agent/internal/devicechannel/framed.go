package devicechannel

import (
	"context"
	"encoding/binary"
	"errors"
	"time"

	"github.com/gorilla/websocket"
)

// RespondFramed serves a single authenticated request and bounded typed binary frames.
// A Controller cancellation frame stops data production while retaining the channel for cleanup acknowledgement.
func (client Client) RespondFramed(ctx context.Context, id string, maxRequestBytes int64, handle func(context.Context, []byte, func(byte, []byte) error) error) error {
	socket, err := client.dial(ctx, streamPath(id))
	if err != nil {
		return err
	}
	defer socket.Close()
	stop := context.AfterFunc(ctx, func() { _ = socket.Close() })
	defer stop()
	socket.SetReadLimit(maxRequestBytes)
	if err = socket.SetReadDeadline(time.Now().Add(10 * time.Second)); err != nil {
		return err
	}
	kind, data, err := socket.ReadMessage()
	if err != nil {
		return err
	}
	if kind != websocket.BinaryMessage {
		return errors.New("expected binary retained content request")
	}
	if err = socket.SetReadDeadline(time.Time{}); err != nil {
		return err
	}
	command, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() { _, _, _ = socket.ReadMessage(); cancel() }()
	send := func(kind byte, body []byte) error {
		if len(body) > 1024*1024 {
			return errors.New("retained content frame too large")
		}
		frame := make([]byte, 5+len(body))
		frame[0] = kind
		binary.BigEndian.PutUint32(frame[1:5], uint32(len(body)))
		copy(frame[5:], body)
		if err := socket.SetWriteDeadline(time.Now().Add(30 * time.Second)); err != nil {
			return err
		}
		return socket.WriteMessage(websocket.BinaryMessage, frame)
	}
	if err = handle(command, data, send); err != nil {
		return err
	}
	return closeStream(socket)
}
