package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
)

func TestMountPassesExactToolAndRequiresReceipt(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux Runtime socket")
	}
	for _, test := range []struct {
		name     string
		response string
		want     string
	}{
		{"confirmed", `{"mountPath":"/opt/hitchlet-tools/python"}`, "/opt/hitchlet-tools/python\n"},
		{"missing mount path", `{}`, ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			socket := filepath.Join(t.TempDir(), "tool.sock")
			listener, err := net.Listen("unix", socket)
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			requests := make(chan toolRequest, 1)
			server := &http.Server{Handler: http.HandlerFunc(func(out http.ResponseWriter, in *http.Request) {
				var received toolRequest
				if in.URL.Path != "/tool" || in.Method != http.MethodPost ||
					json.NewDecoder(in.Body).Decode(&received) != nil {
					http.Error(out, "invalid request", http.StatusBadRequest)
					return
				}
				requests <- received
				fmt.Fprint(out, test.response)
			})}
			go server.Serve(listener)
			defer server.Close()
			t.Setenv("HITCHLET_TOOL_SOCKET", socket)

			var out bytes.Buffer
			root := commands(&out)
			err = root.dispatch(&out, root.name, []string{"tool", "mount", "python@3.14.11"})
			if (err == nil) != (test.want != "") || out.String() != test.want {
				t.Fatalf("mount output = %q, error = %v", out.String(), err)
			}
			select {
			case received := <-requests:
				if received != (toolRequest{Action: "mount", Tool: "python@3.14.11"}) {
					t.Fatalf("received request = %#v", received)
				}
			default:
				t.Fatal("Runtime did not receive the tool request")
			}
		})
	}
}

func TestStartupReplaysAnInterruptedReceiptButKeepsRuntimeRejection(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux Runtime socket")
	}
	socket := filepath.Join(t.TempDir(), "tool.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HITCHLET_TOOL_SOCKET", socket)
	var requests atomic.Int32
	server := &http.Server{Handler: http.HandlerFunc(func(out http.ResponseWriter, in *http.Request) {
		var received toolRequest
		if err := json.NewDecoder(in.Body).Decode(&received); err != nil {
			http.Error(out, "invalid request", http.StatusBadRequest)
			return
		}
		if received != (toolRequest{Action: "mount", Tool: "python@3.14.11"}) {
			http.Error(out, "incorrect request", http.StatusBadRequest)
			return
		}
		switch requests.Add(1) {
		case 1:
			fmt.Fprint(out, `{"mountPath":`)
		case 2:
			out.WriteHeader(http.StatusServiceUnavailable)
			fmt.Fprint(out, `{"error":"tool_operation_unconfirmed"}`)
		case 3:
			fmt.Fprint(out, `{"mountPath":"/opt/hitchlet-tools/python"}`)
		default:
			out.WriteHeader(http.StatusConflict)
			fmt.Fprint(out, `{"error":"tool_execution_unconfirmed"}`)
		}
	})}
	go server.Serve(listener)
	defer server.Close()

	got, err := requestStartupTool("mount", "python@3.14.11")
	if err != nil || got.MountPath != "/opt/hitchlet-tools/python" || requests.Load() != 3 {
		t.Fatalf("startup replay: receipt=%#v requests=%d error=%v", got, requests.Load(), err)
	}
	_, err = requestStartupTool("mount", "python@3.14.11")
	if err == nil || err.Error() != "tool_execution_unconfirmed" || requests.Load() != 4 {
		t.Fatalf("startup rejection: requests=%d error=%v", requests.Load(), err)
	}
}
