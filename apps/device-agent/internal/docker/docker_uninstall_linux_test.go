package docker

import "testing"

func TestDockerRemovalPlanLeavesOtherPackagesAlone(t *testing.T) {
	for _, test := range []struct {
		plan    string
		allowed bool
	}{
		{"Remv docker.io:arm64 [29.1.3]", true},
		{"Remv docker.io\nRemv containerd", false},
		{"Remv docker.io\nInst other-service", false},
		{"Remv docker.io\nConf other-service", false},
		{"Purg docker.io", false},
	} {
		if actual := onlySelectedDockerPackage(test.plan, "docker.io"); actual != test.allowed {
			t.Errorf("%q: allowed = %v, want %v", test.plan, actual, test.allowed)
		}
	}
}

func TestPendingDockerRemovalDoesNotCrossInstallation(t *testing.T) {
	directory := t.TempDir()
	record := &managedDockerInstall{EngineID: "native-identity", OperationID: "new-install"}
	path := directory + "/managed-docker-retirement.json"
	saved := dockerRetirement{
		EngineID:           record.EngineID,
		InstallOperationID: "old-install",
		Uninstall:          true,
		Removing:           true,
	}
	if err := saveDockerRetirement(path, saved); err != nil {
		t.Fatal(err)
	}
	if pendingManagedDockerRemoval(directory, record) != nil {
		t.Fatal("stale removal matched a newer installation of the same engine")
	}
	saved.InstallOperationID = record.OperationID
	if err := saveDockerRetirement(path, saved); err != nil {
		t.Fatal(err)
	}
	if pendingManagedDockerRemoval(directory, record) == nil {
		t.Fatal("matching interrupted removal could not resume")
	}
}
