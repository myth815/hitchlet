package devicechannel

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestCancellableResponseRevokesTheCommandOnStreamClose(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	peers := make(chan *websocket.Conn, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		upgrader := websocket.Upgrader{}
		if peer, err := upgrader.Upgrade(w, req, nil); err == nil {
			peers <- peer
		}
	}))
	defer server.Close()
	origin, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	result := make(chan error, 1)
	go func() {
		result <- New(*origin, "fixture").RespondCancellable(ctx, "call", 4096, func(command context.Context, _ []byte) (any, error) {
			close(started)
			<-command.Done()
			return nil, command.Err()
		})
	}()
	var peer *websocket.Conn
	select {
	case peer = <-peers:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	defer peer.Close()
	if err := peer.WriteMessage(websocket.BinaryMessage, []byte(`{}`)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	_ = peer.Close()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) || ctx.Err() != nil {
			t.Fatalf("command got %v with active management session %v", err, ctx.Err())
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
}

func TestRelayServiceWaitsForControllerAndReleasesOnCancel(t *testing.T) {
	for _, test := range []struct {
		name string
		want error
	}{
		{name: "ready"},
		{name: "rejected", want: errServiceRejected},
		{name: "canceled", want: context.Canceled},
		{name: "disconnected", want: context.Canceled},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, done := context.WithTimeout(context.Background(), 5*time.Second)
			defer done()
			requests := make(chan *websocket.Conn, 1)
			data := make(chan *websocket.Conn, 1)
			const credential = "installed-fixture"
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if req.Header.Get("Authorization") != "Bearer "+credential {
					http.Error(w, "forbidden", http.StatusForbidden)
					return
				}
				upgrader := websocket.Upgrader{}
				peer, err := upgrader.Upgrade(w, req, nil)
				if err != nil {
					return
				}
				if req.URL.Path == controlPath {
					requests <- peer
				} else {
					data <- peer
				}
			}))
			defer server.Close()
			origin, err := url.Parse(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			// Commands capture a copy of Client before its control session opens.
			client := New(*origin, credential)
			registrationClient := client
			control, err := client.OpenControl(ctx, controlPath)
			if err != nil {
				t.Fatal(err)
			}
			defer control.Close()
			remote := <-requests
			defer remote.Close()
			deadline, _ := ctx.Deadline()
			_ = remote.SetReadDeadline(deadline)
			_ = remote.SetWriteDeadline(deadline)
			go func() {
				for {
					var frame struct {
						Type string `json:"type"`
						ID   string `json:"id"`
					}
					var raw json.RawMessage
					if control.Receive(&raw, 5*time.Second) != nil || json.Unmarshal(raw, &frame) != nil {
						return
					}
					control.HandleServiceReply(frame.Type, raw)
				}
			}()
			relayContext, cancel := context.WithCancel(ctx)
			defer cancel()
			local, application := net.Pipe()
			defer application.Close()
			_ = application.SetDeadline(deadline)
			const service = "4f3b17de-de45-4777-8461-a652a401091b"
			result := make(chan error, 1)
			go func() { result <- registrationClient.RelayService(relayContext, service, local) }()
			var opened map[string]string
			if err := remote.ReadJSON(&opened); err != nil || opened["type"] != "service.open" || opened["serviceId"] != service || opened["id"] == "" {
				t.Fatalf("expected bound stream request, got %v (%v)", opened, err)
			}
			select {
			case peer := <-data:
				peer.Close()
				t.Fatal("device dialed before stream was acknowledged")
			default:
			}
			switch test.name {
			case "ready":
				if err := remote.WriteJSON(map[string]string{"type": "service.ready", "id": opened["id"]}); err != nil {
					t.Fatal(err)
				}
				select {
				case peer := <-data:
					defer peer.Close()
					_ = peer.SetReadDeadline(deadline)
					_ = peer.SetWriteDeadline(deadline)
					if _, err := application.Write([]byte("ping")); err != nil {
						t.Fatal(err)
					}
					if kind, bytes, err := peer.ReadMessage(); err != nil || kind != websocket.BinaryMessage || string(bytes) != "ping" {
						t.Fatalf("expected ping, got %q (%v)", bytes, err)
					}
					if err := peer.WriteMessage(websocket.BinaryMessage, []byte("pong")); err != nil {
						t.Fatal(err)
					}
					if err := closeStream(peer); err != nil {
						t.Fatal(err)
					}
					var bytes [4]byte
					if _, err := io.ReadFull(application, bytes[:]); err != nil || string(bytes[:]) != "pong" {
						t.Fatalf("expected pong, got %q (%v)", bytes, err)
					}
				case <-ctx.Done():
					t.Fatal("device did not dial the acknowledged stream")
				}
			case "rejected":
				if err := remote.WriteJSON(map[string]string{"type": "service.rejected", "id": opened["id"]}); err != nil {
					t.Fatal(err)
				}
			case "canceled":
				cancel()
			case "disconnected":
				_ = control.Close()
			}
			select {
			case err := <-result:
				if !errors.Is(err, test.want) {
					t.Fatalf("relay result %v, want %v", err, test.want)
				}
			case <-ctx.Done():
				t.Fatal("relay did not release the service stream")
			}
			if _, pending := control.replies.Load(opened["id"]); pending {
				t.Fatal("completed stream retained a pending control reply")
			}
		})
	}
}
