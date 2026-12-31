package devicechannel

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const fixtureArchiveService = "92581fa7-21ee-4bb1-8d47-9cbab44faa9a"

func TestArchiveUploadResumesWithOnlyTheController(t *testing.T) {
	data := bytes.Repeat([]byte("frozen archive\n"), archiveChunkBytes/14+7200)
	grant := ArchiveUpload{
		ServiceID: fixtureArchiveService, TaskID: "archive-task-1",
		Digest: fmt.Sprintf("sha256:%x", sha256.Sum256(data)), Bytes: int64(len(data)),
	}
	var opens atomic.Int32
	client, ctx := archiveController(t, func(peer *websocket.Conn) {
		if !readArchiveDescriptor(t, peer, grant) {
			return
		}
		switch opens.Add(1) {
		case 1:
			writeArchiveReply(t, peer, "ready", 0)
			if !readArchiveChunk(t, peer, 0, data[:archiveChunkBytes]) {
				return
			}
			// The Registry has committed the prefix. Drop the socket before the receipt.
		case 2:
			writeArchiveReply(t, peer, "ready", archiveChunkBytes)
			if !readArchiveChunk(t, peer, archiveChunkBytes, data[archiveChunkBytes:]) {
				return
			}
			writeArchiveReply(t, peer, "ready", grant.Bytes)
			readArchiveChunk(t, peer, grant.Bytes, nil)
			// The Registry committed the whole digest. Drop the final receipt too.
		case 3:
			writeArchiveReply(t, peer, "stored", grant.Bytes)
		default:
			t.Error("unexpected archive stream")
		}
	})
	source := &archiveReadLog{ReaderAt: bytes.NewReader(data)}
	if err := client.UploadArchive(ctx, grant, source); err != nil {
		t.Fatalf("upload failed: %v", err)
	}
	if opens.Load() != 3 || !slices.Equal(source.offsets, []int64{0, archiveChunkBytes}) {
		t.Fatalf("unexpected reads %v over %d streams", source.offsets, opens.Load())
	}
}

func TestArchiveUploadRejectsAnUnconfirmedReceipt(t *testing.T) {
	grant := ArchiveUpload{
		ServiceID: fixtureArchiveService, TaskID: "archive-task-2",
		Digest: fmt.Sprintf("sha256:%x", sha256.Sum256([]byte("test"))), Bytes: 4,
	}
	client, ctx := archiveController(t, func(peer *websocket.Conn) {
		if readArchiveDescriptor(t, peer, grant) {
			writeArchiveReply(t, peer, "stored", 3)
		}
	})
	source := &archiveReadLog{ReaderAt: strings.NewReader("test")}
	err := client.UploadArchive(ctx, grant, source)
	if !errors.Is(err, errArchiveReceipt) || len(source.offsets) != 0 {
		t.Fatalf("expected an invalid receipt without reading content, got %v and %v", err, source.offsets)
	}
}

func TestArchiveUploadCancellationClosesTheDataSocket(t *testing.T) {
	grant := ArchiveUpload{
		ServiceID: fixtureArchiveService, TaskID: "archive-task-3",
		Digest: fmt.Sprintf("sha256:%x", sha256.Sum256([]byte("test"))), Bytes: 4,
	}
	opened := make(chan struct{})
	closed := make(chan struct{})
	client, lifetime := archiveController(t, func(peer *websocket.Conn) {
		defer close(closed)
		if !readArchiveDescriptor(t, peer, grant) {
			return
		}
		close(opened)
		if _, _, err := peer.ReadMessage(); err == nil {
			t.Error("unexpected data after a canceled upload")
		}
	})
	ctx, cancel := context.WithCancel(lifetime)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- client.UploadArchive(ctx, grant, strings.NewReader("test")) }()
	select {
	case <-opened:
		cancel()
	case <-lifetime.Done():
		t.Fatal("archive stream was not opened")
	}
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
	select {
	case <-closed:
	case <-lifetime.Done():
		t.Fatal("archive stream stayed open after cancellation")
	}
}

type archiveReadLog struct {
	io.ReaderAt
	offsets []int64
}

func (log *archiveReadLog) ReadAt(p []byte, offset int64) (int, error) {
	log.offsets = append(log.offsets, offset)
	return log.ReaderAt.ReadAt(p, offset)
}

func archiveController(t *testing.T, serve func(*websocket.Conn)) (Client, context.Context) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	var pending sync.Map
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if request.URL.Path != controlPath {
			if _, found := pending.LoadAndDelete(request.URL.Path); !found {
				w.WriteHeader(http.StatusForbidden)
				return
			}
		}
		upgrader := websocket.Upgrader{}
		peer, err := upgrader.Upgrade(w, request, nil)
		if err != nil {
			t.Errorf("fixture upgrade: %v", err)
			return
		}
		defer peer.Close()
		deadline, _ := ctx.Deadline()
		_ = peer.SetReadDeadline(deadline)
		_ = peer.SetWriteDeadline(deadline)
		if request.URL.Path != controlPath {
			serve(peer)
			return
		}
		for {
			var opened map[string]string
			if peer.ReadJSON(&opened) != nil {
				return
			}
			if opened["type"] != "service.open" || opened["serviceId"] != fixtureArchiveService || opened["id"] == "" {
				t.Errorf("unexpected service request %v", opened)
				return
			}
			pending.Store(streamPath(opened["id"]), true)
			if peer.WriteJSON(map[string]string{"type": "service.ready", "id": opened["id"]}) != nil {
				return
			}
		}
	}))
	t.Cleanup(server.Close)
	origin, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	transport := server.Client().Transport.(*http.Transport)
	client := New(*origin, "").WithTLS(transport.TLSClientConfig.Clone(), string(ca))
	control, err := client.OpenControl(ctx, controlPath)
	if err != nil {
		t.Fatal(err)
	}
	readerDone := make(chan struct{})
	t.Cleanup(func() { _ = control.Close(); <-readerDone })
	go func() {
		defer close(readerDone)
		for {
			var raw json.RawMessage
			var reply struct {
				Type string `json:"type"`
			}
			if control.Receive(&raw, 5*time.Second) != nil || json.Unmarshal(raw, &reply) != nil {
				return
			}
			control.HandleServiceReply(reply.Type, raw)
		}
	}()
	return client, ctx
}

func readArchiveDescriptor(t *testing.T, peer *websocket.Conn, expected ArchiveUpload) bool {
	t.Helper()
	kind, data, err := peer.ReadMessage()
	var actual ArchiveUpload
	if err != nil || kind != websocket.BinaryMessage || len(data) < 2 ||
		int(binary.BigEndian.Uint16(data[:2])) != len(data)-2 || json.Unmarshal(data[2:], &actual) != nil ||
		actual.TaskID != expected.TaskID || actual.Digest != expected.Digest || actual.Bytes != expected.Bytes || actual.ServiceID != "" {
		t.Errorf("invalid archive descriptor: %v (%v)", actual, err)
		return false
	}
	return true
}

func readArchiveChunk(t *testing.T, peer *websocket.Conn, offset int64, expected []byte) bool {
	t.Helper()
	kind, header, err := peer.ReadMessage()
	if err != nil || kind != websocket.BinaryMessage || len(header) != 12 ||
		binary.BigEndian.Uint64(header[:8]) != uint64(offset) || binary.BigEndian.Uint32(header[8:]) != uint32(len(expected)) {
		t.Errorf("wrong chunk header for offset %d and %d bytes: %v (%v)", offset, len(expected), header, err)
		return false
	}
	for len(expected) > 0 {
		kind, data, err := peer.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage || len(data) == 0 || len(data) > min(len(expected), archiveFrameBytes) ||
			!bytes.Equal(data, expected[:len(data)]) {
			t.Errorf("invalid %d-byte archive frame: %v", len(data), err)
			return false
		}
		expected = expected[len(data):]
	}
	return true
}

func writeArchiveReply(t *testing.T, peer *websocket.Conn, state string, offset int64) {
	t.Helper()
	reply, _ := json.Marshal(map[string]any{"state": state, "offset": offset})
	if err := peer.WriteMessage(websocket.BinaryMessage, reply); err != nil {
		t.Errorf("failed to send the archive receipt: %v", err)
	}
}
