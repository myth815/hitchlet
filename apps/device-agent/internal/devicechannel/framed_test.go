package devicechannel

import (
	"context"
	"encoding/binary"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestFramedCancellationKeepsCleanupReceipt(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	peers := make(chan *websocket.Conn, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u := websocket.Upgrader{}
		p, e := u.Upgrade(w, r, nil)
		if e == nil {
			peers <- p
		}
	}))
	defer server.Close()
	origin, _ := url.Parse(server.URL)
	done := make(chan error, 1)
	go func() {
		done <- New(*origin, "fixture").RespondFramed(ctx, "call", 4096, func(command context.Context, request []byte, send func(byte, []byte) error) error {
			if string(request) != "selection" {
				t.Error("wrong request")
			}
			if err := send(0, []byte(`{"status":200}`)); err != nil {
				return err
			}
			if err := send(1, []byte("bytes")); err != nil {
				return err
			}
			<-command.Done()
			return send(2, []byte(`{"closed":true,"complete":false}`))
		})
	}()
	p := <-peers
	defer p.Close()
	_ = p.SetReadDeadline(time.Now().Add(3 * time.Second))
	if err := p.WriteMessage(websocket.BinaryMessage, []byte("selection")); err != nil {
		t.Fatal(err)
	}
	read := func(expected byte, want string) {
		t.Helper()
		kind, b, err := p.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage || len(b) < 5 || b[0] != expected || binary.BigEndian.Uint32(b[1:5]) != uint32(len(b)-5) || string(b[5:]) != want {
			t.Fatalf("frame %d %q %v", expected, b, err)
		}
	}
	read(0, `{"status":200}`)
	read(1, "bytes")
	if err := p.WriteMessage(websocket.BinaryMessage, []byte("cancel")); err != nil {
		t.Fatal(err)
	}
	read(2, `{"closed":true,"complete":false}`)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
}
