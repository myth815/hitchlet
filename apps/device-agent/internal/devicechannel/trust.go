package devicechannel

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"sync"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

type TrustState struct {
	ExpiresAtMs int64  `json:"expiresAtMs"`
	Authority   string `json:"authority"`
}

func (client Client) TrustState() *TrustState {
	if client.tlsConfig == nil {
		return nil
	}
	config := client.tlsConfig.Load()
	leaf := config.Certificates[0].Leaf
	return &TrustState{ExpiresAtMs: leaf.NotAfter.UnixMilli(), Authority: config.authority}
}

type deviceTLS struct {
	*tls.Config
	authority string
}

func newDeviceTLS(config *tls.Config, ca string) *deviceTLS {
	block, _ := pem.Decode([]byte(ca))
	return &deviceTLS{Config: config, authority: fmt.Sprintf("%x", sha256.Sum256(block.Bytes))}
}

func (client Client) RegisterTrust(ctx context.Context, commands map[string]CommandHandler, directory string, cfg service.Config) func() {
	if client.tlsConfig == nil {
		return func() {}
	}
	ctx, cancel := context.WithCancel(ctx)
	var updating sync.Mutex
	commands["device.trust"] = func(_ context.Context, raw json.RawMessage) error {
		var command struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &command); err != nil {
			return err
		}
		go func() {
			err := client.Respond(ctx, command.ID, 32768, func(data []byte) (any, error) {
				updating.Lock()
				defer updating.Unlock()
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				var trust service.Trust
				if err := json.Unmarshal(data, &trust); err != nil {
					return nil, err
				}
				current := client.tlsConfig.Load()
				host := ""
				if cfg.Listener != nil {
					leaf := current.Certificates[0].Leaf
					if len(leaf.IPAddresses) == 1 {
						host = leaf.IPAddresses[0].String()
					} else if len(leaf.DNSNames) == 1 {
						host = leaf.DNSNames[0]
					} else {
						return nil, errors.New("missing listener identity")
					}
				}
				next, err := service.InstallTrust(directory, cfg, trust, host)
				if err != nil {
					return nil, err
				}
				client.tlsConfig.Store(newDeviceTLS(next, trust.CA))
				return client.TrustState(), nil
			})
			if err != nil {
				log.Printf("Device trust update: %v", err)
			}
		}()
		return nil
	}
	// Finish any write already underway before reconnect loads the identity
	// or retirement removes the trust files. Never wait for network I/O here.
	return func() {
		cancel()
		updating.Lock()
		updating.Unlock()
	}
}
