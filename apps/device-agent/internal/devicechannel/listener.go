package devicechannel

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const controlPath = "/v1/devices/connect"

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
func (client Client) Listen(ctx context.Context, address string) (Client, func(), error) {
	if client.tlsConfig == nil {
		return client, nil, errors.New("missing listener identity")
	}
	tlsConfig := client.tlsConfig.Load().Clone()
	tlsConfig.GetConfigForClient = func(*tls.ClientHelloInfo) (*tls.Config, error) {
		return client.tlsConfig.Load().Config, nil
	}
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return client, nil, err
	}
	listener = tls.NewListener(listener, tlsConfig)
	ctx, cancel := context.WithCancel(ctx)
	session := &receiver{ctx: ctx, waiting: make(map[string]*streamWaiter)}
	control := make(chan *websocket.Conn)
	var claimed bool
	upgrader := websocket.Upgrader{}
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
		socket, err := upgrader.Upgrade(w, r, nil)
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
		socket, err := upgrader.Upgrade(w, r, nil)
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
	server := &http.Server{ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, Handler: mux}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	shutdown := func() { cancel(); server.Close(); listener.Close() }
	select {
	case socket := <-control:
		session.control = newControl(socket)
		client.receiver = session
		return client, func() { shutdown(); session.control.Close() }, nil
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
	return session.awaitStream(ctx, path, nil, func() error {
		return session.control.Send(map[string]string{"type": "stream.ready", "id": strings.TrimPrefix(path, "/v1/devices/streams/")}, 10*time.Second)
	})
}

func (session *receiver) awaitStream(ctx context.Context, path string, rejected <-chan bool, announce func() error) (*websocket.Conn, error) {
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
	if err := announce(); err != nil {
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
	case <-rejected:
		return nil, errServiceRejected
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
