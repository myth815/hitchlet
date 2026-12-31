package devicechannel

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/gorilla/websocket"
)

var errServiceRejected = errors.New("Controller rejected the device service stream")

// HandleServiceReply consumes a reply for an outstanding request on this control.
// A late reply cannot start or cancel any other stream.
func (control *Control) HandleServiceReply(kind string, raw json.RawMessage) bool {
	if kind != "service.ready" && kind != "service.rejected" {
		return false
	}
	var frame struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(raw, &frame) == nil {
		if reply, ok := control.replies.LoadAndDelete(frame.ID); ok {
			reply.(chan bool) <- kind == "service.ready"
		}
	}
	return true
}

// RelayService requests one byte stream for a service bound by the Controller.
// The current management session supplies the peer identity and decides who dials.
func (client Client) RelayService(ctx context.Context, serviceID string, local io.ReadWriteCloser) error {
	defer local.Close()
	return client.withServiceStream(ctx, serviceID, func(ctx context.Context, socket *websocket.Conn) error {
		return relayBytes(ctx, socket, local)
	})
}

func (client Client) withServiceStream(ctx context.Context, serviceID string, use func(context.Context, *websocket.Conn) error) error {
	var control *Control
	if client.receiver != nil {
		control = client.receiver.control
	} else if client.currentControl != nil {
		control = client.currentControl.Load()
	}
	if control == nil {
		return errors.New("Device control session unavailable")
	}
	if err := control.closed.Err(); err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(control.closed, cancel)
	defer stop()
	if err := ctx.Err(); err != nil {
		return err
	}

	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return err
	}
	random[6] = random[6]&0x0f | 0x40
	random[8] = random[8]&0x3f | 0x80
	id := fmt.Sprintf("%x-%x-%x-%x-%x", random[0:4], random[4:6], random[6:8], random[8:10], random[10:16])
	reply := make(chan bool, 1)
	control.replies.Store(id, reply)
	defer control.replies.Delete(id)

	setup, opened := context.WithTimeout(ctx, websocket.DefaultDialer.HandshakeTimeout)
	defer opened()
	announce := func() error {
		return control.Send(map[string]string{"type": "service.open", "serviceId": serviceID, "id": id}, 10*time.Second)
	}

	var socket *websocket.Conn
	var err error
	if client.receiver != nil {
		// Install the waiter before announcing readiness to the Controller.
		socket, err = client.receiver.awaitStream(setup, streamPath(id), reply, announce)
	} else {
		if err = announce(); err != nil {
			return err
		}
		select {
		case ready := <-reply:
			if !ready {
				return errServiceRejected
			}
			socket, err = client.dial(setup, streamPath(id))
		case <-setup.Done():
			return setup.Err()
		}
	}
	opened()
	if err != nil {
		return err
	}
	defer socket.Close()
	return use(ctx, socket)
}
