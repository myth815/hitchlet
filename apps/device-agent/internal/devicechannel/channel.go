// Package devicechannel carries device commands and data over WebSockets.
package devicechannel

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"time"

	"github.com/gorilla/websocket"
)

type Client struct {
	origin     url.URL
	credential string
}

func New(origin url.URL, credential string) Client {
	if origin.Scheme == "https" {
		origin.Scheme = "wss"
	} else {
		origin.Scheme = "ws"
	}
	return Client{origin: origin, credential: credential}
}

func (client Client) dial(ctx context.Context, path string) (*websocket.Conn, error) {
	address := client.origin
	address.Path = path
	headers := http.Header{"Authorization": {"Bearer " + client.credential}}
	socket, response, err := websocket.DefaultDialer.DialContext(ctx, address.String(), headers)
	if err != nil && response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	return socket, err
}

// Control has one reader and one writer, independent of streams opened for its commands.
type Control struct {
	socket *websocket.Conn
}

func (client Client) OpenControl(ctx context.Context, path string) (*Control, error) {
	socket, err := client.dial(ctx, path)
	if err != nil {
		return nil, err
	}
	socket.SetReadLimit(16_384)
	return &Control{socket: socket}, nil
}

func (control *Control) Receive(frame any, timeout time.Duration) error {
	if err := control.socket.SetReadDeadline(time.Now().Add(timeout)); err != nil {
		return err
	}
	return control.socket.ReadJSON(frame)
}

func (control *Control) Send(frame any, timeout time.Duration) error {
	if err := control.socket.SetWriteDeadline(time.Now().Add(timeout)); err != nil {
		return err
	}
	return control.socket.WriteJSON(frame)
}

func (control *Control) Close() error {
	return control.socket.Close()
}

func (client Client) SendReceipt(ctx context.Context, path string, receipt any) error {
	payload, err := json.Marshal(receipt)
	if err != nil {
		return err
	}
	socket, err := client.dial(ctx, path)
	if err != nil {
		return err
	}
	defer socket.Close()
	stop := context.AfterFunc(ctx, func() { _ = socket.Close() })
	defer stop()
	if err := socket.SetWriteDeadline(time.Now().Add(10 * time.Second)); err != nil {
		return err
	}
	if err := socket.WriteMessage(websocket.BinaryMessage, payload); err != nil {
		return err
	}
	return closeStream(socket)
}

// Relay connects a local binary stream to the Controller. Cancelling the session
// closes both ends. The setup deadline applies only to opening the WebSocket.
func (client Client) Relay(ctx, setup context.Context, path string, local io.ReadWriteCloser) error {
	defer local.Close()
	socket, err := client.dial(setup, path)
	if err != nil {
		return err
	}
	socket.SetReadLimit(1024 * 1024)
	stop := context.AfterFunc(ctx, func() {
		_ = socket.Close()
		_ = local.Close()
	})
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer local.Close()
		for {
			kind, reader, err := socket.NextReader()
			if err != nil || kind != websocket.BinaryMessage {
				return
			}
			if _, err := io.Copy(local, reader); err != nil {
				return
			}
		}
	}()
	defer func() {
		_ = socket.Close()
		_ = local.Close()
		<-done
	}()
	buffer := make([]byte, 32*1024)
	for {
		n, readErr := local.Read(buffer)
		if n > 0 {
			if err := socket.SetWriteDeadline(time.Now().Add(30 * time.Second)); err != nil {
				return err
			}
			if err := socket.WriteMessage(websocket.BinaryMessage, buffer[:n]); err != nil {
				return err
			}
		}
		if readErr != nil {
			return closeStream(socket)
		}
	}
}

func closeStream(socket *websocket.Conn) error {
	return socket.WriteControl(websocket.CloseMessage,
		websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
}
