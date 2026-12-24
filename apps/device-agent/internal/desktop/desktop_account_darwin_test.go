package desktop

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

func TestMacARDCanControl(t *testing.T) {
	for _, tc := range []struct {
		privileges uint32
		control    bool
	}{
		{macARDAccess | macARDControl, true},
		{macARDAccess | macARDControl | 0x4, true},
		{macARDAccess, false},
		{macARDControl, false},
		{macARDAccess | macARDObserveOnly, false},
		{macARDAccess | macARDControl | macARDObserveOnly, false},
		{0, false},
	} {
		if got := macARDCanControl(tc.privileges); got != tc.control {
			t.Errorf("macARDCanControl(%#x) = %v, want %v", tc.privileges, got, tc.control)
		}
	}
}
