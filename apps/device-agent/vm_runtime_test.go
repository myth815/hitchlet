package main

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"testing"
	"time"
)

func TestVMRuntimePipe(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestVMRuntimePipeFixture$")
	cmd.Env = append(os.Environ(), "HITCHLET_TEST_VM_RUNTIME_PIPE=1")
	cmd.Stderr = os.Stderr
	worker, err := startVMRuntimeWorker(cmd)
	if err != nil {
		t.Fatal(err)
	}
	first := vmPipeRequest{ID: "00000000-0000-4000-8000-000000000001", Operation: "facts", Request: json.RawMessage(`{}`)}
	second := vmPipeRequest{ID: "00000000-0000-4000-8000-000000000002", Operation: "action", Request: json.RawMessage(`{}`)}
	type result struct {
		request vmPipeRequest
		receipt vmPipeReceipt
		err     error
	}
	results := make(chan result, 2)
	for _, request := range []vmPipeRequest{first, second} {
		go func() {
			receipt, err := worker.exchange(ctx, request)
			results <- result{request, receipt, err}
		}()
	}
	for range 2 {
		reply := <-results
		if reply.err != nil {
			t.Fatal(reply.err)
		}
		if reply.receipt.ID != reply.request.ID || string(reply.receipt.Body) != `"`+reply.request.Operation+`"` {
			t.Fatalf("reply for %s: %+v", reply.request.Operation, reply.receipt)
		}
	}
	cancel()
	select {
	case <-worker.done:
	case <-time.After(3 * time.Second):
		t.Fatal("driver did not exit after its stdin was closed")
	}
}

func TestVMRuntimePipeFixture(t *testing.T) {
	if os.Getenv("HITCHLET_TEST_VM_RUNTIME_PIPE") != "1" {
		return
	}
	reader := json.NewDecoder(os.Stdin)
	writer := json.NewEncoder(os.Stdout)
	requests := make([]vmPipeRequest, 2)
	for i := range requests {
		if err := reader.Decode(&requests[i]); err != nil {
			t.Fatal(err)
		}
	}
	for _, request := range []vmPipeRequest{requests[1], requests[0]} {
		body, err := json.Marshal(request.Operation)
		if err != nil {
			t.Fatal(err)
		}
		if err := writer.Encode(vmPipeReceipt{ID: request.ID, Status: 200, Body: body}); err != nil {
			t.Fatal(err)
		}
	}
	if err := reader.Decode(new(vmPipeRequest)); err != io.EOF {
		t.Fatalf("expected EOF on shutdown: %v", err)
	}
	os.Exit(0)
}

func TestVMRuntimePreservesOperationDeadline(t *testing.T) {
	expiry := time.Now().Add(15 * time.Minute).UTC()
	raw, err := json.Marshal(map[string]time.Time{"deadline": expiry})
	if err != nil {
		t.Fatal(err)
	}
	got, err := vmRuntimeDeadline("action", raw)
	if err != nil || !got.Equal(expiry) {
		t.Fatalf("action deadline = %v, error %v, want %v", got, err, expiry)
	}
	if _, err := vmRuntimeDeadline("action", json.RawMessage(`{}`)); err == nil {
		t.Fatal("accepted action without a deadline")
	}
}
