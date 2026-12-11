package main

// The query returns labeled settings separately from vendor-specific encodings.
// Keep decoding independent of PowerShell so real CIM replies can be replayed.
type windowsACSettings struct {
	ASUS *asusStateAfterG3 `json:"asus"`
	Rows []firmwareSetting `json:"rows"`
}

func (p windowsACSettings) recovery() acRecoveryMode {
	return firmwareACRecovery(p.Rows, p.ASUS.recovery())
}

// ASUSManagement.GetOptionData("StateAfterG3") can return success and zero
// even for a missing key. Check the separate ErrorCode before reading Value.
// See the ASUS firmware mapping in docs/ENVIRONMENT-POWER.md.
type asusStateAfterG3 struct {
	Success bool    `json:"success"`
	Error   *uint32 `json:"error"`
	Value   *uint32 `json:"value"`
}

func (r *asusStateAfterG3) recovery() acRecoveryMode {
	if r == nil || !r.Success || r.Error == nil || *r.Error != 0 || r.Value == nil {
		return acUnknown
	}
	switch *r.Value {
	case 0:
		return acAlways
	case 1:
		return acOff
	case 2:
		return acLastState
	default:
		return acUnknown
	}
}
