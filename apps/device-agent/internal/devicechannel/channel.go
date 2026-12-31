// Package devicechannel carries device commands and data over WebSockets.
package devicechannel

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

// CommandHandler handles one command on the current device connection.
type CommandHandler func(context.Context, json.RawMessage) error

type Client struct {
	receiver       *receiver
	currentControl *atomic.Pointer[Control]
	tlsConfig      *atomic.Pointer[deviceTLS]
	origin         url.URL
	downloadOrigin *url.URL
	credential     string
	assetDirectory string
}

// A managed listener has no upstream Controller URL. All files are
// delivered over authenticated command streams.
func ManagedListener(directory string) Client {
	return Client{assetDirectory: filepath.Join(directory, "device-assets")}
}

func (client Client) WithTLS(config *tls.Config, ca string) Client {
	client.tlsConfig = &atomic.Pointer[deviceTLS]{}
	client.tlsConfig.Store(newDeviceTLS(config, ca))
	return client
}

// Device traffic and downloads can use different TLS identities at the same
// root. The public download origin keeps its original port and trust chain.
func New(origin url.URL, credential string) Client {
	if origin.Scheme == "https" {
		origin.Scheme = "wss"
	} else {
		origin.Scheme = "ws"
	}
	return Client{
		origin: origin, credential: credential,
		currentControl: new(atomic.Pointer[Control]),
	}
}

func (client Client) WithDownloadOrigin(origin url.URL) Client {
	client.downloadOrigin = &origin
	return client
}

// UsesManagementTLS reports whether the management connection carries the installed identity.
func (client Client) UsesManagementTLS() bool {
	return client.tlsConfig != nil && (client.receiver != nil || client.origin.Scheme == "wss")
}

func (client Client) dial(ctx context.Context, path string) (*websocket.Conn, error) {
	if client.receiver != nil {
		return client.receiver.stream(ctx, path)
	}
	address := client.origin
	address.Path = path
	dialer := *websocket.DefaultDialer
	var headers http.Header
	if client.tlsConfig == nil {
		headers = http.Header{"Authorization": {"Bearer " + client.credential}}
	} else {
		dialer.TLSClientConfig = client.tlsConfig.Load().Config
	}
	socket, response, err := dialer.DialContext(ctx, address.String(), headers)
	if err != nil && response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	return socket, err
}

// OpenArtifact reads an immutable release from the enrolled Controller origin.
func (client Client) OpenArtifact(ctx context.Context, path string) (io.ReadCloser, error) {
	if client.assetDirectory != "" {
		return client.openStagedAsset(path)
	}
	address := client.origin
	if client.downloadOrigin != nil {
		address = *client.downloadOrigin
	} else if address.Scheme == "wss" {
		address.Scheme = "https"
	} else {
		address.Scheme = "http"
	}
	address.Path = path
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address.String(), nil)
	if err != nil {
		return nil, err
	}
	httpClient := *http.DefaultClient
	httpClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	response, err := httpClient.Do(request)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		return nil, fmt.Errorf("Controller artifact download: HTTP %d", response.StatusCode)
	}
	return response.Body, nil
}

// Control has one reader and one writer, independent of streams opened for its commands.
type Control struct {
	socket  *websocket.Conn
	writer  sync.Mutex
	replies sync.Map
	closed  context.Context
	cancel  context.CancelFunc
}

func newControl(socket *websocket.Conn) *Control {
	socket.SetReadLimit(16_384)
	closed, cancel := context.WithCancel(context.Background())
	return &Control{socket: socket, closed: closed, cancel: cancel}
}

func (client Client) OpenControl(ctx context.Context, path string) (*Control, error) {
	if client.receiver != nil {
		return client.receiver.control, nil
	}
	socket, err := client.dial(ctx, path)
	if err != nil {
		return nil, err
	}
	control := newControl(socket)
	if client.currentControl != nil {
		client.currentControl.Store(control)
	}
	return control, nil
}

// LocalIP identifies the actual outgoing path, including on multi-homed devices.
func (control *Control) LocalIP() net.IP {
	if a, ok := control.socket.LocalAddr().(*net.TCPAddr); ok {
		return a.IP
	}
	return nil
}

func (control *Control) Receive(frame any, timeout time.Duration) error {
	if err := control.socket.SetReadDeadline(time.Now().Add(timeout)); err != nil {
		return err
	}
	return control.socket.ReadJSON(frame)
}

func (control *Control) Send(frame any, timeout time.Duration) error {
	control.writer.Lock()
	defer control.writer.Unlock()
	if err := control.socket.SetWriteDeadline(time.Now().Add(timeout)); err != nil {
		return err
	}
	return control.socket.WriteJSON(frame)
}

func (control *Control) Close() error {
	control.cancel()
	// A normal close confirms receipt of the terminal retired state to the
	// Controller. A broken transport must remain eligible for redial.
	_ = closeStream(control.socket)
	return control.socket.Close()
}

// Respond reads one bounded JSON request and sends the operation receipt on the same stream.
func (client Client) Respond(ctx context.Context, id string, maxRequestBytes int64, handle func([]byte) (any, error)) error {
	return client.respond(ctx, id, maxRequestBytes, false, func(_ context.Context, body []byte) (any, error) {
		return handle(body)
	})
}

// RespondCancellable also cancels long-running work when the command stream closes.
func (client Client) RespondCancellable(ctx context.Context, id string, maxRequestBytes int64, handle func(context.Context, []byte) (any, error)) error {
	return client.respond(ctx, id, maxRequestBytes, true, handle)
}

func (client Client) respond(ctx context.Context, id string, maxRequestBytes int64, cancelOnClose bool, handle func(context.Context, []byte) (any, error)) error {
	socket, err := client.dial(ctx, streamPath(id))
	if err != nil {
		return err
	}
	defer socket.Close()
	stop := context.AfterFunc(ctx, func() { _ = socket.Close() })
	defer stop()
	socket.SetReadLimit(maxRequestBytes)
	if err := socket.SetReadDeadline(time.Now().Add(10 * time.Second)); err != nil {
		return err
	}
	kind, data, err := socket.ReadMessage()
	if err != nil {
		return err
	}
	if kind != websocket.BinaryMessage {
		return errors.New("expected binary JSON device request")
	}
	if cancelOnClose {
		if err := socket.SetReadDeadline(time.Time{}); err != nil {
			return err
		}
		requestCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		go func() {
			// A call has one request. A remote close or extra frame ends its authority.
			_, _, _ = socket.ReadMessage()
			cancel()
		}()
		ctx = requestCtx
	}
	receipt, err := handle(ctx, data)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	payload, err := json.Marshal(receipt)
	if err != nil {
		return err
	}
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
func (client Client) Relay(ctx, setup context.Context, id string, local io.ReadWriteCloser) error {
	defer local.Close()
	socket, err := client.dial(setup, streamPath(id))
	if err != nil {
		return err
	}
	return relayBytes(ctx, socket, local)
}

func relayBytes(ctx context.Context, socket *websocket.Conn, local io.ReadWriteCloser) error {
	socket.SetReadLimit(1024 * 1024)
	stop := context.AfterFunc(ctx, func() {
		_ = socket.Close()
		_ = local.Close()
	})
	defer stop()
	done := make(chan struct{})
	var remoteErr error
	go func() {
		remoteErr = readBinaryStream(socket, local)
		close(done)
		_ = local.Close()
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
			if ctx.Err() != nil {
				return ctx.Err()
			}
			select {
			case <-done:
				if websocket.IsCloseError(remoteErr, websocket.CloseNormalClosure, websocket.CloseNoStatusReceived) {
					return nil
				}
				return remoteErr
			default:
				if errors.Is(readErr, io.EOF) {
					return closeStream(socket)
				}
				return readErr
			}
		}
	}
}

func readBinaryStream(socket *websocket.Conn, local io.Writer) error {
	for {
		kind, reader, err := socket.NextReader()
		if err != nil {
			return err
		}
		if kind != websocket.BinaryMessage {
			return errors.New("expected binary device data")
		}
		if _, err := io.Copy(local, reader); err != nil {
			return err
		}
	}
}

func streamPath(id string) string {
	return "/v1/devices/streams/" + id
}

func closeStream(socket *websocket.Conn) error {
	return socket.WriteControl(websocket.CloseMessage,
		websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
}
