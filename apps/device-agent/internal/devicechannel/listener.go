package devicechannel

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const controlPath = "/v1/devices/connect"

// Both upgrade directions use the installed credential, with distinct bearer values.
func directionalBearer(credential, role string) string {
	mac := hmac.New(sha256.New, []byte(credential))
	mac.Write([]byte("hitchlet/device-channel/" + role))
	return "Bearer " + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

type streamWaiter struct {
	ctx    context.Context
	socket chan *websocket.Conn
}

type receiver struct {
	ctx     context.Context
	control *Control
	mu      sync.Mutex
	waiting map[string]*streamWaiter
}

// Listen accepts one Controller session. The returned cleanup closes its listener
// and control socket before the agent starts its next session.
func (client Client) Listen(ctx context.Context, address, cert, key string) (Client, func(), error) {
	var tlsConfig *tls.Config
	if cert != "" {
		pair, err := tls.LoadX509KeyPair(cert, key)
		if err != nil {
			return client, nil, err
		}
		tlsConfig = &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS12}
	}
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return client, nil, err
	}
	if tlsConfig != nil {
		listener = tls.NewListener(listener, tlsConfig)
	}
	ctx, cancel := context.WithCancel(ctx)
	session := &receiver{ctx: ctx, waiting: make(map[string]*streamWaiter)}
	control := make(chan *websocket.Conn)
	var claimed bool
	upgrader := websocket.Upgrader{}
	controllerBearer := directionalBearer(client.credential, "controller")
	deviceHeaders := http.Header{"Authorization": {directionalBearer(client.credential, "device")}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+controlPath, func(w http.ResponseWriter, r *http.Request) {
		session.mu.Lock()
		if claimed {
			session.mu.Unlock()
			http.Error(w, "control session in use", http.StatusConflict)
			return
		}
		claimed = true
		session.mu.Unlock()
		socket, err := upgrader.Upgrade(w, r, deviceHeaders)
		if err != nil {
			session.mu.Lock()
			claimed = false
			session.mu.Unlock()
			return
		}
		select {
		case control <- socket:
		case <-ctx.Done():
			socket.Close()
		}
	})
	mux.HandleFunc("GET /v1/devices/streams/{id}", func(w http.ResponseWriter, r *http.Request) {
		session.mu.Lock()
		waiter := session.waiting[r.URL.Path]
		delete(session.waiting, r.URL.Path)
		session.mu.Unlock()
		if waiter == nil {
			http.NotFound(w, r)
			return
		}
		socket, err := upgrader.Upgrade(w, r, deviceHeaders)
		if err != nil {
			select {
			case waiter.socket <- nil:
			case <-waiter.ctx.Done():
			case <-ctx.Done():
			}
			return
		}
		select {
		case waiter.socket <- socket:
		case <-waiter.ctx.Done():
			socket.Close()
		case <-ctx.Done():
			socket.Close()
		}
	})
	server := &http.Server{ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !hmac.Equal([]byte(r.Header.Get("Authorization")), []byte(controllerBearer)) {
			http.Error(w, "device credential required", http.StatusUnauthorized)
			return
		}
		mux.ServeHTTP(w, r)
	})}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	shutdown := func() { cancel(); server.Close(); listener.Close() }
	select {
	case socket := <-control:
		socket.SetReadLimit(16_384)
		session.control = &Control{socket: socket}
		client.receiver = session
		return client, func() { shutdown(); socket.Close() }, nil
	case err := <-done:
		shutdown()
		return client, nil, err
	case <-ctx.Done():
		shutdown()
		return client, nil, ctx.Err()
	}
}

// The command handler announces when it is ready for the command's data socket.
// Only that one pending stream can consume the authenticated upgrade.
func (session *receiver) stream(ctx context.Context, path string) (*websocket.Conn, error) {
	// Bound an abandoned stream offer by the same upgrade budget as outgoing streams.
	// A shorter command setup deadline or a closed session releases it earlier.
	ctx, cancel := context.WithTimeout(ctx, websocket.DefaultDialer.HandshakeTimeout)
	defer cancel()
	waiter := &streamWaiter{ctx: ctx, socket: make(chan *websocket.Conn)}
	session.mu.Lock()
	if _, exists := session.waiting[path]; exists {
		session.mu.Unlock()
		return nil, errors.New("device stream already pending")
	}
	session.waiting[path] = waiter
	session.mu.Unlock()
	defer func() {
		session.mu.Lock()
		if session.waiting[path] == waiter {
			delete(session.waiting, path)
		}
		session.mu.Unlock()
	}()
	err := session.control.Send(map[string]string{"type": "stream.ready", "id": strings.TrimPrefix(path, "/v1/devices/streams/")}, 10*time.Second)
	if err != nil {
		return nil, err
	}
	select {
	case socket := <-waiter.socket:
		if socket == nil {
			return nil, errors.New("device stream upgrade failed")
		}
		return socket, nil
	case <-session.ctx.Done():
		return nil, session.ctx.Err()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
