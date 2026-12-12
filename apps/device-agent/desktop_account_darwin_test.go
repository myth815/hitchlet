package main

import "testing"

func TestParseMacARDPrivileges(t *testing.T) {
	for _, tc := range []struct {
		output string
		want   uint32
	}{
		{"dsAttrTypeNative:naprivs: -2147483646\n", macARDAccess | macARDControl},
		{"naprivs: -2147483646\n", macARDAccess | macARDControl},
		{"dsAttrTypeNative:naprivs: 0\n", 0},
		{"UniqueID: 502\n", 0},
	} {
		if got := parseMacARDPrivileges(tc.output); got != tc.want {
			t.Errorf("parseMacARDPrivileges(%q) = %#x, want %#x", tc.output, got, tc.want)
		}
	}
}
