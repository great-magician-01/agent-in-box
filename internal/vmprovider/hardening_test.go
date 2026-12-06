package vmprovider

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"
)

// TestQemuHelperProcess is not a real test. When the test binary is copied to
// a qemu-named path and re-executed, it sleeps to simulate a live QEMU while
// the parent test exercises pidfile handling.
func TestQemuHelperProcess(t *testing.T) {
	if os.Getenv("AGENT_IN_BOX_QEMU_HELPER") != "1" {
		return
	}
	time.Sleep(60 * time.Second)
}

func startQemuNamedHelper(t *testing.T) *exec.Cmd {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Skipf("cannot resolve test executable: %v", err)
	}
	suffix := ""
	if runtime.GOOS == "windows" {
		suffix = ".exe"
	}
	helperPath := filepath.Join(t.TempDir(), "qemu-system-helper"+suffix)
	data, err := os.ReadFile(executable)
	if err != nil {
		t.Skipf("cannot read test executable: %v", err)
	}
	if err := os.WriteFile(helperPath, data, 0o700); err != nil {
		t.Skipf("cannot stage qemu-named helper: %v", err)
	}
	command := exec.Command(helperPath, "-test.run=^TestQemuHelperProcess$")
	command.Env = append(os.Environ(), "AGENT_IN_BOX_QEMU_HELPER=1")
	if err := command.Start(); err != nil {
		t.Skipf("cannot start qemu-named helper: %v", err)
	}
	t.Cleanup(func() {
		if command.Process != nil {
			_ = command.Process.Kill()
		}
		_ = command.Wait()
	})
	return command
}

func writeTestMetadata(t *testing.T, provider *QemuProvider, vmID string, state VmState) *vmMetadata {
	t.Helper()
	vmDir := filepath.Join(provider.config.StorageRoot, vmID)
	if err := os.MkdirAll(vmDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if state.DiskPath == "" {
		state.DiskPath = filepath.Join(vmDir, "disk.qcow2")
	}
	metadata := &vmMetadata{
		Spec:  VmSpec{ID: vmID, BaseImagePath: "base.qcow2", CPUCount: 2, MemoryMB: 2048, DiskSizeGB: 20},
		State: state,
	}
	if err := provider.save(metadata); err != nil {
		t.Fatal(err)
	}
	return metadata
}

func TestGetVmStatePreservesLaunchIntent(t *testing.T) {
	root := t.TempDir()
	provider, err := NewQemuProvider(QemuConfig{StorageRoot: root})
	if err != nil {
		t.Fatal(err)
	}
	writeTestMetadata(t, provider, "vm-starting", VmState{
		ID:         "vm-starting",
		PowerState: PowerStarting,
		LaunchID:   "launch-intent-1",
		LastError:  "previous failure",
	})
	metadataPath := filepath.Join(root, "vm-starting", metadataFilename)
	before, err := os.ReadFile(metadataPath)
	if err != nil {
		t.Fatal(err)
	}

	state, err := provider.GetVmState(context.Background(), "vm-starting")
	if err != nil {
		t.Fatalf("get state: %v", err)
	}
	if state.PowerState != PowerStarting || state.LaunchID != "launch-intent-1" {
		t.Fatalf("launch intent was reconciled away: %+v", state)
	}
	if state.LastError != "previous failure" {
		t.Fatalf("last error changed: %+v", state)
	}
	after, err := os.ReadFile(metadataPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("GetVmState rewrote metadata for a persisted launch intent")
	}
}

func TestGetVmStateDoesNotPersistQmpFailure(t *testing.T) {
	root := t.TempDir()
	provider, err := NewQemuProvider(QemuConfig{StorageRoot: root})
	if err != nil {
		t.Fatal(err)
	}
	ticks, err := processStartTicks(os.Getpid())
	if err != nil {
		t.Skipf("cannot read process start time: %v", err)
	}
	writeTestMetadata(t, provider, "vm-qmp", VmState{
		ID:                "vm-qmp",
		PowerState:        PowerRunning,
		PID:               os.Getpid(),
		ProcessStartTicks: ticks,
		Transport:         transportUnix,
	})
	state, err := provider.GetVmState(context.Background(), "vm-qmp")
	if err != nil {
		t.Fatalf("get state: %v", err)
	}
	if state.PowerState != PowerError || state.LastError == "" {
		t.Fatalf("caller did not see a QMP error state: %+v", state)
	}
	persisted, err := provider.load("vm-qmp")
	if err != nil {
		t.Fatal(err)
	}
	if persisted.State.PowerState != PowerRunning || persisted.State.LastError != "" {
		t.Fatalf("transient QMP failure was persisted: %+v", persisted.State)
	}
}

func TestRequireStoppedClearsStalePidfileForUnrelatedProcess(t *testing.T) {
	root := t.TempDir()
	provider, err := NewQemuProvider(QemuConfig{StorageRoot: root})
	if err != nil {
		t.Fatal(err)
	}
	vmDir := filepath.Join(root, "vm-stale-pid")
	if err := os.MkdirAll(vmDir, 0o700); err != nil {
		t.Fatal(err)
	}
	pidPath := filepath.Join(vmDir, "qemu.pid")
	if err := os.WriteFile(pidPath, []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
		t.Fatal(err)
	}
	metadata := &vmMetadata{
		Spec: VmSpec{ID: "vm-stale-pid"},
		State: VmState{
			ID:         "vm-stale-pid",
			PowerState: PowerStopped,
			Transport:  transportUnix,
			DiskPath:   filepath.Join(vmDir, "disk.qcow2"),
		},
	}
	if err := provider.requireStopped(metadata); err != nil {
		t.Fatalf("unrelated live PID blocked requireStopped: %v", err)
	}
	if _, err := os.Stat(pidPath); !os.IsNotExist(err) {
		t.Fatalf("stale pidfile was not removed: %v", err)
	}
}

func TestRequireStoppedStillRejectsQemuImages(t *testing.T) {
	root := t.TempDir()
	provider, err := NewQemuProvider(QemuConfig{StorageRoot: root})
	if err != nil {
		t.Fatal(err)
	}
	helper := startQemuNamedHelper(t)
	vmDir := filepath.Join(root, "vm-live-qemu")
	if err := os.MkdirAll(vmDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vmDir, "qemu.pid"), []byte(strconv.Itoa(helper.Process.Pid)), 0o600); err != nil {
		t.Fatal(err)
	}
	metadata := &vmMetadata{
		Spec: VmSpec{ID: "vm-live-qemu"},
		State: VmState{
			ID:         "vm-live-qemu",
			PowerState: PowerStopped,
			Transport:  transportUnix,
			DiskPath:   filepath.Join(vmDir, "disk.qcow2"),
		},
	}
	if err := provider.requireStopped(metadata); !errors.Is(err, ErrNotStopped) {
		t.Fatalf("live qemu process was not rejected: %v", err)
	}
	if _, err := os.Stat(filepath.Join(vmDir, "qemu.pid")); err != nil {
		t.Fatalf("live qemu pidfile must be kept: %v", err)
	}
}

func TestStartVmRefusesLivePidfileProcess(t *testing.T) {
	root := t.TempDir()
	provider, err := NewQemuProvider(QemuConfig{
		SystemBinary: filepath.Join(t.TempDir(), "missing-qemu-system"),
		ImageBinary:  filepath.Join(t.TempDir(), "missing-qemu-img"),
		StorageRoot:  root,
	})
	if err != nil {
		t.Fatal(err)
	}
	vmDir := filepath.Join(root, "vm-pidfile")
	if err := os.MkdirAll(vmDir, 0o700); err != nil {
		t.Fatal(err)
	}
	helper := startQemuNamedHelper(t)
	writeTestMetadata(t, provider, "vm-pidfile", VmState{
		ID:         "vm-pidfile",
		PowerState: PowerStopped,
		Transport:  transportUnix,
	})
	if err := os.WriteFile(filepath.Join(vmDir, "qemu.pid"), []byte(strconv.Itoa(helper.Process.Pid)), 0o600); err != nil {
		t.Fatal(err)
	}

	_, startErr := provider.StartVm(context.Background(), "vm-pidfile")
	if !errors.Is(startErr, ErrQmpUnavailable) {
		t.Fatalf("StartVm did not refuse a live pidfile process: %v", startErr)
	}
	if !processAlive(helper.Process.Pid) {
		t.Fatal("helper exited before the assertion; refusal was not proven")
	}
}

func TestCreateVmRemovesNewDirectoryOnFailure(t *testing.T) {
	root := t.TempDir()
	base := filepath.Join(t.TempDir(), "base.qcow2")
	if err := os.WriteFile(base, []byte("base"), 0o600); err != nil {
		t.Fatal(err)
	}
	provider, err := NewQemuProvider(QemuConfig{
		SystemBinary: "unused-qemu-system",
		ImageBinary:  filepath.Join(t.TempDir(), "missing-qemu-img"),
		StorageRoot:  filepath.Join(root, "vms"),
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = provider.CreateVm(context.Background(), VmSpec{
		ID: "vm-orphan", BaseImagePath: base, CPUCount: 2, MemoryMB: 2048, DiskSizeGB: 20,
	})
	if err == nil {
		t.Fatal("expected CreateVm to fail without qemu-img")
	}
	vmDir := filepath.Join(root, "vms", "vm-orphan")
	if _, statErr := os.Stat(vmDir); !os.IsNotExist(statErr) {
		t.Fatalf("failed CreateVm left an orphan directory: %v", statErr)
	}
}

func TestLoadVMCredentialsRebuildsPartialSet(t *testing.T) {
	vmDir := t.TempDir()
	tlsDir := filepath.Join(vmDir, "tls")
	if err := os.MkdirAll(tlsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tlsDir, tlsCACertFile), []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	credentials, err := loadVMCredentials(vmDir)
	if err != nil {
		t.Fatalf("partial credentials were not rebuilt: %v", err)
	}
	for _, name := range []string{
		tlsCACertFile, tlsServerCertFile, tlsServerKeyFile, tlsClientCertFile, tlsClientKeyFile,
	} {
		if _, err := os.Stat(filepath.Join(tlsDir, name)); err != nil {
			t.Fatalf("rebuilt credentials are missing %s: %v", name, err)
		}
	}
	if len(credentials.Fingerprint) != 64 {
		t.Fatalf("unexpected fingerprint %q", credentials.Fingerprint)
	}
	if _, err := pinnedClientConfig(credentials); err != nil {
		t.Fatalf("rebuilt credentials are unusable: %v", err)
	}
}

func TestLoadVMCredentialsKeepsPartialSetForLiveQemu(t *testing.T) {
	vmDir := t.TempDir()
	tlsDir := filepath.Join(vmDir, "tls")
	if err := os.MkdirAll(tlsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tlsDir, tlsCACertFile), []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vmDir, "qemu.pid"), []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadVMCredentials(vmDir); err == nil {
		t.Fatal("partial credentials were rebuilt while a process was alive")
	}
	if _, err := os.Stat(filepath.Join(tlsDir, tlsCACertFile)); err != nil {
		t.Fatalf("partial credentials must be preserved for a live process: %v", err)
	}
}

func TestStartVmRemovesDeadPidfileAndProceeds(t *testing.T) {
	root := t.TempDir()
	provider, err := NewQemuProvider(QemuConfig{
		SystemBinary: filepath.Join(t.TempDir(), "missing-qemu-system"),
		ImageBinary:  filepath.Join(t.TempDir(), "missing-qemu-img"),
		StorageRoot:  root,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Obtain a PID whose process has already exited without guessing a value.
	executable, err := os.Executable()
	if err != nil {
		t.Skipf("cannot resolve test executable: %v", err)
	}
	exited := exec.Command(executable, "-test.run=^$")
	if err := exited.Run(); err != nil {
		t.Fatalf("run short-lived helper: %v", err)
	}
	deadPID := exited.Process.Pid
	if processAlive(deadPID) {
		t.Skipf("pid %d was reused before the assertion", deadPID)
	}
	vmDir := filepath.Join(root, "vm-dead-pidfile")
	if err := os.MkdirAll(vmDir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeTestMetadata(t, provider, "vm-dead-pidfile", VmState{
		ID:         "vm-dead-pidfile",
		PowerState: PowerStopped,
		Transport:  transportUnix,
	})
	pidPath := filepath.Join(vmDir, "qemu.pid")
	if err := os.WriteFile(pidPath, []byte(strconv.Itoa(deadPID)), 0o600); err != nil {
		t.Fatal(err)
	}

	_, startErr := provider.StartVm(context.Background(), "vm-dead-pidfile")
	if startErr == nil {
		t.Fatal("expected the launch to fail because the configured qemu binary is missing")
	}
	if errors.Is(startErr, ErrQmpUnavailable) {
		t.Fatalf("a dead pidfile still blocked the launch: %v", startErr)
	}
	if _, err := os.Stat(pidPath); !os.IsNotExist(err) {
		t.Fatalf("stale pidfile was not removed: %v", err)
	}
}

// Guard against accidental changes to the persisted JSON shape used by the
// list fallback. The new field must stay optional and additive.
func TestVmStateStaleJSONIsOptional(t *testing.T) {
	data, err := json.Marshal(VmState{ID: "vm-1"})
	if err != nil {
		t.Fatal(err)
	}
	if string(data) == "" || containsJSONField(data, "stale") {
		t.Fatalf("stale field must be omitted when false: %s", data)
	}
	data, err = json.Marshal(VmState{ID: "vm-1", Stale: true})
	if err != nil {
		t.Fatal(err)
	}
	if !containsJSONField(data, "stale") {
		t.Fatalf("stale field missing when true: %s", data)
	}
}

func containsJSONField(data []byte, field string) bool {
	var decoded map[string]json.RawMessage
	if err := json.Unmarshal(data, &decoded); err != nil {
		return false
	}
	_, ok := decoded[field]
	return ok
}
