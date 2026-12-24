package main

import (
	"encoding/json"
	"testing"
)

func TestDesktopCommandAcceptsOnlyNativeManagedAccount(t *testing.T) {
	account := desktopAccount{
		Platform: desktopPlatform, Username: "hitchlet-4", Principal: "1002",
		Marker: "00000000-0000-4000-8000-000000000001",
	}
	request := desktopRequest{Action: "enable", Account: account, Password: "abc12_Q-"}
	read := func(request desktopRequest) error {
		data, err := json.Marshal(request)
		if err != nil {
			t.Fatal(err)
		}
		_, err = decodeDesktopRequest(data)
		return err
	}
	if err := read(request); err != nil {
		t.Fatal(err)
	}
	request.Account.Username = "root"
	if err := read(request); err == nil {
		t.Fatal("accepted a non-managed account")
	}
	request.Account = account
	request.Action = "inspect"
	if err := read(request); err == nil {
		t.Fatal("accepted a credential in an inspect request")
	}
	request.Password = ""
	if err := read(request); err != nil {
		t.Fatal(err)
	}
}

func TestChooseDesktopAccountSkipsUserNamesAndRejectsOrphanedBindings(t *testing.T) {
	const identity = "00000000-0000-4000-8000-000000000002"
	occupied := map[string]desktopAccount{"hitchlet": {Username: "hitchlet", Principal: "501"}}
	next, err := chooseDesktopAccount(occupied, identity)
	if err != nil || next.Username != "hitchlet-2" || next.Marker != identity {
		t.Fatalf("incorrect choice: %+v, %v", next, err)
	}
	occupied["hitchlet-2"] = desktopAccount{
		Username: "hitchlet-2", Platform: desktopPlatform, Principal: "502",
		Marker: "00000000-0000-4000-8000-000000000001",
	}
	if _, err := chooseDesktopAccount(occupied, identity); err == nil {
		t.Fatal("account without its local ownership record did not require cleanup")
	}
	saved := occupied["hitchlet-2"]
	replacement := saved
	replacement.Principal = "503"
	if sameDesktopAccount(replacement, saved) {
		t.Fatal("accepted a recreated same-name account")
	}
}
