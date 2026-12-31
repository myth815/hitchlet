package vm

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/agent"
	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

const vmRequestBytes = 256 * 1024
const vmResponseBytes = 1024 * 1024

type vmRuntimeConfig struct {
	Node            string `json:"node"`
	Entrypoint      string `json:"entrypoint"`
	Config          string `json:"config"`
	ManagedByDevice bool   `json:"managedByDevice,omitempty"`
}

type deviceVMRuntime struct {
	serviceContext context.Context
	backend        string
	config         vmRuntimeConfig
	mu             sync.Mutex
	worker         *vmRuntimeWorker
	archiveStages  sync.Map // one native stage/cleanup per exact target across reconnects
}

type vmPipeRequest struct {
	ID                       string          `json:"id"`
	Operation                string          `json:"operation"`
	NativeRuntimeNamespaceID string          `json:"nativeRuntimeNamespaceId"`
	Request                  json.RawMessage `json:"request"`
}

type vmPipeReceipt struct {
	ID     string          `json:"id"`
	Status int             `json:"status"`
	Body   json.RawMessage `json:"body,omitempty"`
}

type vmRuntimeWorker struct {
	inbox   chan vmPipeRequest
	done    chan struct{}
	mu      sync.Mutex
	pending map[string]chan vmPipeReceipt
}

func loadDeviceVMRuntime(ctx context.Context, directory string) (*deviceVMRuntime, error) {
	var backend string
	switch runtime.GOOS {
	case "darwin":
		backend = "tart"
	case "windows":
		backend = "hyperv"
	default:
		return nil, nil
	}
	file, err := os.Open(filepath.Join(directory, "vm-runtime.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	var config vmRuntimeConfig
	decoder := json.NewDecoder(io.LimitReader(file, 16_384))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(&config); err != nil {
		return nil, err
	}
	if !filepath.IsAbs(config.Node) || !filepath.IsAbs(config.Entrypoint) || !filepath.IsAbs(config.Config) {
		return nil, errors.New("VM runtime requires absolute paths for node, entrypoint and config")
	}
	return &deviceVMRuntime{serviceContext: ctx, backend: backend, config: config}, nil
}

type vmAgentRuntime struct {
	vm *deviceVMRuntime
}

func (adapter vmAgentRuntime) RegisterHandlers(client devicechannel.Client, commands map[string]devicechannel.CommandHandler) {
	adapter.vm.handlers(client, commands)
}

func (adapter vmAgentRuntime) Wait() {
	adapter.vm.waitForWorker()
}

// One cancellation function owns exactly one loaded VM worker, including failed reloads.
func StartAgentRuntime(ctx context.Context, directory string) (agent.Runtime, func(), error) {
	vmContext, stopVM := context.WithCancel(ctx)
	vm, err := loadDeviceVMRuntime(vmContext, directory)
	closeVM := func() {
		stopVM()
		if vm != nil {
			vm.waitForWorker()
		}
	}
	if vm == nil {
		return nil, closeVM, err
	}
	return vmAgentRuntime{vm: vm}, closeVM, err
}

func (vm *deviceVMRuntime) handlers(client devicechannel.Client, commands map[string]devicechannel.CommandHandler) {
	vm.contentHandler(client, commands)
	for _, operation := range []string{"facts", "action"} {
		commands[vm.backend+"."+operation] = func(session context.Context, raw json.RawMessage) error {
			var command struct {
				ID string `json:"id"`
			}
			if err := json.Unmarshal(raw, &command); err != nil {
				return err
			}
			if !relayID.MatchString(command.ID) {
				return errors.New("VM runtime command has an invalid ID")
			}
			go vm.respond(session, client, command.ID, operation)
			return nil
		}
	}
}

const vmFactsTimeout = 30 * time.Second

func vmRuntimeDeadline(operation string, request json.RawMessage) (time.Time, error) {
	if operation == "facts" {
		return time.Now().Add(vmFactsTimeout), nil
	}
	var limits struct {
		Deadline time.Time `json:"deadline"`
	}
	if err := json.Unmarshal(request, &limits); err != nil {
		return time.Time{}, err
	}
	if limits.Deadline.IsZero() {
		return time.Time{}, errors.New("VM runtime action is missing its deadline")
	}
	return limits.Deadline, nil
}

func (vm *deviceVMRuntime) respond(session context.Context, client devicechannel.Client, id, operation string) {
	ctx := session
	if operation == "facts" {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(session, vmFactsTimeout)
		defer cancel()
	}
	type receipt struct {
		Status int             `json:"status"`
		Body   json.RawMessage `json:"body,omitempty"`
	}
	_ = client.Respond(ctx, id, vmRequestBytes, func(data []byte) (any, error) {
		var request vmPipeRequest
		if err := json.Unmarshal(data, &request); err != nil {
			return nil, err
		}
		if !relayID.MatchString(request.NativeRuntimeNamespaceID) || len(request.Request) == 0 {
			return nil, errors.New("VM runtime request is missing its namespace or action")
		}
		deadline, err := vmRuntimeDeadline(operation, request.Request)
		if err != nil {
			return receipt{Status: 400}, nil
		}
		if !time.Now().Before(deadline) {
			return receipt{Status: 408}, nil
		}
		// The local operation and its journal outlive a dropped Controller socket.
		operationContext, stop := context.WithDeadline(vm.serviceContext, deadline)
		defer stop()
		request.ID = id
		request.Operation = operation
		worker, err := vm.localWorker()
		if err != nil {
			return nil, err
		}
		result, err := worker.exchange(operationContext, request)
		return receipt{result.Status, result.Body}, err
	})
}

func (vm *deviceVMRuntime) waitForWorker() {
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if vm.worker != nil {
		<-vm.worker.done
	}
}

func (vm *deviceVMRuntime) localWorker() (*vmRuntimeWorker, error) {
	vm.mu.Lock()
	defer vm.mu.Unlock()
	if err := vm.serviceContext.Err(); err != nil {
		return nil, err
	}
	if vm.worker != nil {
		select {
		case <-vm.worker.done:
		default:
			return vm.worker, nil
		}
	}
	cmd := exec.CommandContext(vm.serviceContext, vm.config.Node, vm.config.Entrypoint, "--stdio")
	cmd.Env = append(os.Environ(), "HITCHLET_"+vm.configEnvironment()+"_RUNTIME_CONFIG="+vm.config.Config)
	cmd.Stderr = os.Stderr
	worker, err := startVMRuntimeWorker(cmd)
	if err == nil {
		vm.worker = worker
	}
	return worker, err
}

func (vm *deviceVMRuntime) configEnvironment() string {
	if vm.backend == "tart" {
		return "TART"
	}
	return "HYPERV"
}

func startVMRuntimeWorker(cmd *exec.Cmd) (*vmRuntimeWorker, error) {
	input, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		_ = input.Close()
		return nil, err
	}
	cmd.Cancel = input.Close
	cmd.WaitDelay = 10 * time.Second
	if err := cmd.Start(); err != nil {
		_ = input.Close()
		_ = output.Close()
		return nil, err
	}
	worker := &vmRuntimeWorker{
		inbox: make(chan vmPipeRequest), done: make(chan struct{}),
		pending: make(map[string]chan vmPipeReceipt),
	}
	go worker.read(cmd, output)
	go worker.write(cmd, input)
	return worker, nil
}

func (worker *vmRuntimeWorker) write(cmd *exec.Cmd, input io.Writer) {
	writer := json.NewEncoder(input)
	for {
		select {
		case <-worker.done:
			return
		case request := <-worker.inbox:
			if err := writer.Encode(request); err != nil {
				_ = cmd.Process.Kill()
				return
			}
		}
	}
}

func (worker *vmRuntimeWorker) read(cmd *exec.Cmd, output io.Reader) {
	defer close(worker.done)
	scanner := bufio.NewScanner(output)
	scanner.Buffer(make([]byte, 4096), vmResponseBytes)
	for scanner.Scan() {
		var receipt vmPipeReceipt
		if err := json.Unmarshal(scanner.Bytes(), &receipt); err != nil || receipt.Status < 200 || receipt.Status > 599 || !relayID.MatchString(receipt.ID) {
			_ = cmd.Process.Kill()
			break
		}
		worker.mu.Lock()
		reply := worker.pending[receipt.ID]
		delete(worker.pending, receipt.ID)
		if reply != nil {
			reply <- receipt
		}
		worker.mu.Unlock()
	}
	if scanner.Err() != nil {
		_ = cmd.Process.Kill()
	}
	if err := cmd.Wait(); err != nil {
		log.Printf("VM runtime driver exited: %v", err)
	}
}

func (worker *vmRuntimeWorker) exchange(ctx context.Context, request vmPipeRequest) (vmPipeReceipt, error) {
	reply := make(chan vmPipeReceipt, 1)
	worker.mu.Lock()
	worker.pending[request.ID] = reply
	worker.mu.Unlock()
	defer func() {
		worker.mu.Lock()
		delete(worker.pending, request.ID)
		worker.mu.Unlock()
	}()
	select {
	case worker.inbox <- request:
	case <-ctx.Done():
		return vmPipeReceipt{}, ctx.Err()
	case <-worker.done:
		return vmPipeReceipt{}, errors.New("VM runtime driver exited")
	}
	select {
	case result := <-reply:
		return result, nil
	case <-ctx.Done():
		return vmPipeReceipt{}, ctx.Err()
	case <-worker.done:
		select {
		case result := <-reply:
			return result, nil
		default:
			return vmPipeReceipt{}, fmt.Errorf("VM runtime driver exited before replying to %s", request.Operation)
		}
	}
}
