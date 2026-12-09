package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

type tools []string

func (t *tools) String() string { return strings.Join(*t, ",") }
func (t *tools) Set(value string) error {
	*t = append(*t, value)
	return nil
}

type request struct {
	Action string `json:"action"`
	Tool   string `json:"tool"`
}

type receipt struct {
	MountPath string `json:"mountPath"`
	Command   string `json:"command"`
	Error     string `json:"error"`
}

func do(action, tool string) (receipt, error) {
	var result receipt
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
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 30 * time.Second}
	body, err := json.Marshal(request{Action: action, Tool: tool})
	if err != nil {
		return result, err
	}
	response, err := client.Post("http://runtime/tool", "application/json", bytes.NewReader(body))
	if err != nil {
		return result, fmt.Errorf("Runtime 请求未确认，可对原工具重试: %w", err)
	}
	defer response.Body.Close()
	if err := json.NewDecoder(io.LimitReader(response.Body, 65536)).Decode(&result); err != nil {
		return result, errors.New("Runtime 回执无法读取")
	}
	if response.StatusCode != http.StatusOK {
		if result.Error != "" {
			return result, errors.New(result.Error)
		}
		return result, fmt.Errorf("Runtime 请求失败 (HTTP %d)", response.StatusCode)
	}
	if action == "mount" && !filepath.IsAbs(result.MountPath) {
		return result, errors.New("Runtime 未确认工具挂载路径")
	}
	return result, nil
}

func run(args []string) error {
	if len(args) > 0 && args[0] == "init" {
		flags := flag.NewFlagSet("init", flag.ContinueOnError)
		var required tools
		flags.Var(&required, "tool", "required tool reference")
		if err := flags.Parse(args[1:]); err != nil {
			return err
		}
		command := flags.Args()
		if len(command) == 0 {
			return errors.New("init 缺少 -- 后面的启动命令")
		}
		const directory = "/run/hitchlet-tools/bin"
		path := os.Getenv("PATH")
		prefix := directory + string(os.PathListSeparator)
		if path != directory && !strings.HasPrefix(path, prefix) {
			if err := os.Setenv("PATH", prefix+path); err != nil {
				return err
			}
		}
		for _, tool := range required {
			if _, err := do("mount", tool); err != nil {
				return fmt.Errorf("启动工具 %s: %w", tool, err)
			}
		}
		return execute(command[0], command)
	}
	if len(args) >= 3 && args[0] == "tool" {
		action, tool := args[1], args[2]
		if action == "run" {
			if len(args) < 4 || args[3] != "--" {
				return errors.New("用法: hitchlet tool run <tool> -- [arguments]")
			}
			result, err := do("run", tool)
			if err != nil {
				return err
			}
			if !filepath.IsAbs(result.Command) {
				return errors.New("Runtime 未返回绝对命令路径")
			}
			return execute(result.Command, append([]string{result.Command}, args[4:]...))
		}
		if len(args) == 3 {
			switch action {
			case "prepare", "mount", "deactivate", "unmount":
				result, err := do(action, tool)
				if err != nil {
					return err
				}
				if result.MountPath != "" {
					fmt.Println(result.MountPath)
				}
				return nil
			}
		}
	}
	return errors.New("用法: hitchlet init [--tool <tool>] -- <command> | hitchlet tool <prepare|mount|run|deactivate|unmount> <tool>")
}

func main() {
	if runtime.GOOS != "linux" {
		fmt.Fprintln(os.Stderr, "此版本的本地 Runtime 连接仅在 Linux 启用")
		os.Exit(1)
	}
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
