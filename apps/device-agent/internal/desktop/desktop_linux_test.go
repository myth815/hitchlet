package desktop

import (
	"encoding/hex"
	"encoding/json"
	"testing"
)

func TestVNCPasswordFileMatchesTigerVNC(t *testing.T) {
	encoded := vncPasswordFile("repass12")
	if got := hex.EncodeToString(encoded[:]); got != "533f0451015ea862" {
		t.Fatalf("TigerVNC password format mismatch: %s", got)
	}
}

func TestDesktopDisableRequiresAnExactPackAndNoPassword(t *testing.T) {
	account := desktopAccount{
		Username: "hitchlet", Platform: "linux", Principal: "1000",
		Marker: "00000000-0000-4000-8000-000000000001",
	}
	for _, test := range []struct {
		pack, password string
		ok             bool
	}{
		{"xfce", "", true},
		{"", "", false},
		{"rdp", "", false},
		{"xfce", "12345678", false},
	} {
		request, err := json.Marshal(desktopRequest{
			Action: "disable", Account: account, Desktop: test.pack, Password: test.password,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := decodeDesktopRequest(request); (err == nil) != test.ok {
			t.Errorf("disable request for pack %q accepted = %v, want %v", test.pack, err == nil, test.ok)
		}
	}
	if !ownsDesktopAccount("hitchlet:x:1000:1000:Hitchlet-managed-"+account.Marker+":/home/hitchlet:/bin/sh", account) {
		t.Fatal("owned service account was rejected")
	}
	if ownsDesktopAccount("hitchlet:x:2000:1000:Hitchlet-managed-"+account.Marker+":/home/hitchlet:/bin/sh", account) {
		t.Fatal("recreated service account was accepted")
	}
}
