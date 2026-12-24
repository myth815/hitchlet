package tenant

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

type toolRequest struct {
	Action string `json:"action"`
	Tool   string `json:"tool"`
}

type receipt struct {
	MountPath   string            `json:"mountPath"`
	Command     string            `json:"command"`
	Error       string            `json:"error"`
	Environment map[string]string `json:"environment"`
}

type runtimeRetryableError struct{ error }

func (e *runtimeRetryableError) Unwrap() error { return e.error }

const runtimeRequestTimeout = 30 * time.Second

// A new container can reach the allocation socket while the Agent is restoring it.
// Mount and startup confirmation can replay the same tool until Runtime confirms it.
func requestStartupTool(action, tool string) (receipt, error) {
	ctx, cancel := context.WithTimeout(context.Background(), runtimeRequestTimeout)
	defer cancel()
	for {
		result, err := requestToolWithContext(ctx, action, tool)
		var retryable *runtimeRetryableError
		if !errors.As(err, &retryable) {
			return result, err
		}
		select {
		case <-ctx.Done():
			return result, err
		case <-time.After(250 * time.Millisecond):
		}
	}
}

// The socket is scoped to the current allocation by Runtime.
func requestTool(action, tool string) (receipt, error) {
	return requestToolWithContext(context.Background(), action, tool)
}

func localRuntimeClient() *http.Client {
	socket := os.Getenv("HITCHLET_TOOL_SOCKET")
	if socket == "" {
		socket = "/run/hitchlet/control.sock"
	}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(ctx, "unix", socket)
		},
	}
	return &http.Client{Transport: transport, Timeout: runtimeRequestTimeout}
}

func requestToolWithContext(ctx context.Context, action, tool string) (receipt, error) {
	var result receipt
	if runtime.GOOS != "linux" {
		return result, errors.New("the local Runtime connection is currently available on Linux")
	}
	client := localRuntimeClient()
	defer client.CloseIdleConnections()
	body, err := json.Marshal(toolRequest{Action: action, Tool: tool})
	if err != nil {
		return result, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://runtime/tool", bytes.NewReader(body))
	if err != nil {
		return result, err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := client.Do(request)
	if err != nil {
		return result, &runtimeRetryableError{fmt.Errorf("Runtime request unconfirmed; retry with the same tool: %w", err)}
	}
	defer response.Body.Close()
	if err := json.NewDecoder(io.LimitReader(response.Body, 65536)).Decode(&result); err != nil {
		if response.StatusCode == http.StatusOK && (errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)) {
			return result, &runtimeRetryableError{fmt.Errorf("Runtime receipt interrupted: %w", err)}
		}
		return result, errors.New("invalid Runtime receipt")
	}
	if response.StatusCode != http.StatusOK {
		if result.Error != "" {
			if response.StatusCode == http.StatusServiceUnavailable &&
				(result.Error == "tool_operation_unconfirmed" || result.Error == "tool_mount_unconfirmed") {
				return result, &runtimeRetryableError{errors.New(result.Error)}
			}
			return result, errors.New(result.Error)
		}
		return result, fmt.Errorf("Runtime request failed (HTTP %d)", response.StatusCode)
	}
	if action == "mount" && !filepath.IsAbs(result.MountPath) {
		return result, errors.New("Runtime did not confirm the tool mount path")
	}
	return result, nil
}
