package main

import (
	"encoding/json"
	"net"
	"testing"
)

func TestWolKeepsControlSubnetAndUnknownDriverStatus(t *testing.T) {
	var inv deviceInventory
	for i := 0; i < 22; i++ {
		inv.WolInterfaces = append(inv.WolInterfaces, wolInterface{Name: "eth0", MAC: "02:b4:11:11:11:11", Address: net.IPv4(192, 168, byte(i), 5).String(), Prefix: 24})
	}
	inv.markControlPath(net.ParseIP("192.168.21.5"))
	if len(inv.WolInterfaces) != 16 || inv.WolInterfaces[0].Address != "192.168.21.5" || !inv.WolInterfaces[0].ControlPath || inv.WolInterfaces[1].ControlPath {
		t.Fatalf("wrong control subnet: %+v", inv.WolInterfaces)
	}
	data, err := json.Marshal(inv.WolInterfaces[0])
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(data, &fields); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"magic", "shutdown"} {
		if _, ok := fields[field]; ok {
			t.Fatalf("invented evidence %q", field)
		}
	}
}
