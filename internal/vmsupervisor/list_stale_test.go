package vmsupervisor

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"agent-in-box/internal/vmprovider"
)

func writeRawVmDir(t *testing.T, root, vmID string) {
	t.Helper()
	dir := filepath.Join(root, vmID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, vmMetadataFilename), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestListVmsFallsBackToPersistedState(t *testing.T) {
	root := t.TempDir()
	writeRawVmDir(t, root, "vm-stale")
	writeRawVmDir(t, root, "vm-unreadable")

	provider := newFakeProvider()
	provider.setState(vmprovider.VmState{
		ID: "vm-stale", PowerState: vmprovider.PowerRunning, PID: 4242,
	})
	provider.setState(vmprovider.VmState{
		ID: "vm-unreadable", PowerState: vmprovider.PowerStopped,
	})
	provider.mu.Lock()
	provider.stateErrors["vm-stale"] = context.DeadlineExceeded
	provider.stateErrors["vm-unreadable"] = context.DeadlineExceeded
	provider.peekErrors["vm-unreadable"] = vmprovider.ErrNotFound
	provider.mu.Unlock()

	server := newTestServer(t, provider, root, nil)
	items, err := server.listVms(context.Background())
	if err != nil {
		t.Fatalf("list vms: %v", err)
	}
	if len(items) != 1 {
		t.Fatalf("expected only the recoverable vm, got %+v", items)
	}
	if items[0].ID != "vm-stale" || !items[0].Stale {
		t.Fatalf("persisted state was not marked stale: %+v", items[0])
	}
	if items[0].PowerState != vmprovider.PowerRunning {
		t.Fatalf("persisted power state was not returned: %+v", items[0])
	}
}
