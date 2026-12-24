package main

import (
	"bytes"
	"slices"
	"strings"
	"testing"
)

func TestNestedCommandDispatch(t *testing.T) {
	called := false
	leaf := command{name: "list", description: "List future state.", run: func(args []string) error {
		called = true
		if !slices.Equal(args, []string{"example"}) {
			t.Fatalf("handler arguments = %v", args)
		}
		return nil
	}}
	root := command{name: "hitchlet", children: []command{
		{name: "future", children: []command{{name: "group", children: []command{leaf}}}},
	}}
	var out bytes.Buffer
	if err := root.dispatch(&out, root.name, []string{"help", "future", "group", "list"}); err != nil {
		t.Fatal(err)
	}
	if called || !strings.Contains(out.String(), "hitchlet future group list") {
		t.Fatalf("nested help dispatched handler or printed wrong path: %s", out.String())
	}
	if err := root.dispatch(&out, root.name, []string{"future", "group", "list", "example"}); err != nil {
		t.Fatal(err)
	}
	if !called {
		t.Fatal("nested handler was not called")
	}
	if err := root.dispatch(&out, root.name, []string{"future", "missing"}); err == nil {
		t.Fatal("unregistered command was accepted")
	}
}
