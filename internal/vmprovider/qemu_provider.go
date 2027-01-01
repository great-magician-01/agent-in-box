package vmprovider

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"agent-in-box/internal/qmp"
)

const metadataFilename = "vm.json"

// QEMU user-mode networking maps the guest alias 10.0.2.2 to the host's
// 127.0.0.1. Management surfaces that the in-guest Worker must not reach
// (VNC, QMP, SSH and the Guest/Worker RPC forwards) therefore bind to
// 127.0.0.2, which slirp does not alias. Brokers that the Guest legitimately
// calls stay on 127.0.0.1 and are protected by short-lived tokens.
const hostLoopbackAlias = "127.0.0.2"

type vmMetadata struct {
	Spec      VmSpec    `json:"spec"`
	State     VmState   `json:"state"`
	CreatedAt time.Time `json:"createdAt"`
}

// QemuConfig points the provider at a fixed QEMU toolchain and storage root.
type QemuConfig struct {
	SystemBinary string
	ImageBinary  string
	StorageRoot  string
	Accelerator  string
	CPUModel     string
	Logger       *slog.Logger
}

// QemuProvider manages one qcow2 overlay and one QEMU process per VM.
type QemuProvider struct {
	config QemuConfig
	// locks serializes lifecycle operations per VM. A single supervisor process
	// is the only writer of vm.json, so this is sufficient to prevent concurrent
	// start/stop/suspend/resume races.
	locks keyedMutex
	// resourceLock serializes the persisted cross-VM port/display table. Both
	// explicit and automatically allocated resources use the same namespace.
	resourceLock keyedMutex
}

func NewQemuProvider(config QemuConfig) (*QemuProvider, error) {
	if config.StorageRoot == "" {
		return nil, fmt.Errorf("storage root is required")
	}
	if config.SystemBinary == "" {
		config.SystemBinary = "qemu-system-x86_64"
	}
	if config.ImageBinary == "" {
		config.ImageBinary = "qemu-img"
	}
	if runtime.GOOS == "windows" {
		if !strings.HasSuffix(config.SystemBinary, ".exe") {
			config.SystemBinary += ".exe"
		}
		if !strings.HasSuffix(config.ImageBinary, ".exe") {
			config.ImageBinary += ".exe"
		}
	}
	if config.Accelerator == "" {
		if runtime.GOOS == "windows" {
			config.Accelerator = "whpx"
		} else {
			config.Accelerator = "kvm"
		}
	}
	if config.CPUModel == "" {
		// Phase-0 WHPX validation on Intel Core Ultra 5 225H hung during SMP boot
		// with -cpu max; qemu64 is the verified conservative default until a
		// per-CPU capability probe is implemented.
		if runtime.GOOS == "windows" {
			config.CPUModel = "qemu64"
		} else {
			config.CPUModel = "max"
		}
	}
	if config.Logger == nil {
		config.Logger = slog.Default()
	}
	// Persist absolute paths: a relative storage root resolves differently
	// depending on the supervisor's working directory after a restart.
	absoluteRoot, err := filepath.Abs(config.StorageRoot)
	if err != nil {
		return nil, fmt.Errorf("resolve vm storage root: %w", err)
	}
	config.StorageRoot = absoluteRoot
	if err := os.MkdirAll(config.StorageRoot, 0o700); err != nil {
		return nil, fmt.Errorf("create vm storage root: %w", err)
	}
	return &QemuProvider{config: config}, nil
}

var vmIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)

// Transport names persisted in VmState.Transport.
const (
	transportLegacy = ""
	transportUnix   = "unix"
	transportTLS    = "tls"
)

// defaultTransport selects the strongest transport the platform supports. Unix
// sockets keep QMP off the TCP stack entirely; Windows uses mutually
// authenticated TLS because it has no comparable socket ACL.
func defaultTransport() string {
	if runtime.GOOS == "windows" {
		return transportTLS
	}
	return transportUnix
}

func (p *QemuProvider) qmpSocketPath(metadata *vmMetadata) string {
	return filepath.Join(filepath.Dir(metadata.State.DiskPath), "qmp.sock")
}

// qmpDial opens the QMP connection through the transport recorded for this VM.
// Legacy metadata keeps the historical TCP connection only for a process that
// is already running; new launches always record a secure transport.
func (p *QemuProvider) qmpDial(ctx context.Context, metadata *vmMetadata) (*qmp.Client, error) {
	return p.qmpDialWithTLS(ctx, metadata, nil)
}

// qmpDialWithTLS opens a QMP connection, reusing a prebuilt TLS config when
// one is supplied. StartVm builds the config once before its poll loop instead
// of reading and parsing four PEM files on every retry.
func (p *QemuProvider) qmpDialWithTLS(ctx context.Context, metadata *vmMetadata, config *tls.Config) (*qmp.Client, error) {
	switch metadata.State.Transport {
	case transportUnix:
		return qmp.DialUnix(ctx, p.qmpSocketPath(metadata), nil)
	case transportTLS:
		if config == nil {
			credentials, err := loadVMCredentials(filepath.Dir(metadata.State.DiskPath))
			if err != nil {
				return nil, fmt.Errorf("%w: load vm tls credentials: %v", ErrQmpUnavailable, err)
			}
			config, err = pinnedClientConfig(credentials)
			if err != nil {
				return nil, fmt.Errorf("%w: build qmp tls config: %v", ErrQmpUnavailable, err)
			}
		}
		return qmp.DialTLS(ctx, p.qmpAddress(metadata), config, nil)
	case transportLegacy:
		return qmp.Dial(ctx, p.qmpAddress(metadata), nil)
	default:
		return nil, fmt.Errorf("%w: unknown transport %q", ErrQmpUnavailable, metadata.State.Transport)
	}
}

// consoleURL builds the console endpoint consumed by the control plane proxy.
// The fingerprint and client identity are delivered over the ACL-authenticated
// supervisor API, so the proxy can pin the QEMU certificate without a public
// PKI.
func consoleURL(spec VmSpec, credentials vmCredentials) string {
	query := url.Values{}
	query.Set("fingerprint", credentials.Fingerprint)
	query.Set("ca", credentials.CACertPath)
	query.Set("cert", credentials.ClientCertPath)
	query.Set("key", credentials.ClientKeyPath)
	return fmt.Sprintf(
		"vnc+tls://%s:%d?%s",
		hostLoopbackAlias, vncPort(spec.VNCDisplay), query.Encode(),
	)
}

// newVMUUID returns a random RFC 4122 version 4 UUID. QEMU receives it through
// -uuid and reports it from query-uuid, which is how the supervisor proves that
// a loopback QMP endpoint belongs to the VM recorded in vm.json.
func newVMUUID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("generate vm uuid: %w", err)
	}
	raw[6] = (raw[6] & 0x0f) | 0x40
	raw[8] = (raw[8] & 0x3f) | 0x80
	encoded := hex.EncodeToString(raw[:])
	return encoded[0:8] + "-" + encoded[8:12] + "-" + encoded[12:16] + "-" +
		encoded[16:20] + "-" + encoded[20:32], nil
}

func newLaunchID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("generate launch id: %w", err)
	}
	return hex.EncodeToString(raw[:]), nil
}

func qemuOptionValue(value string) string {
	// QEMU option lists use commas; a literal comma is escaped by doubling it.
	return strings.ReplaceAll(value, ",", ",,")
}

// assertQemuProcess refuses to signal a PID that no longer belongs to QEMU.
// A crashed supervisor can otherwise kill an unrelated process after PID
// reuse. If the image cannot be inspected, killing is refused: an unidentified
// process must never be treated as ours.
func assertQemuProcess(pid int) error {
	image, err := processImage(pid)
	if err != nil || image == "" {
		return fmt.Errorf("refusing to kill pid %d: cannot identify the process image: %v", pid, err)
	}
	if !qemuImageName(image) {
		return fmt.Errorf("refusing to kill pid %d (%s): not a QEMU process", pid, image)
	}
	return nil
}

// qemuImageName reports whether an inspected process image belongs to QEMU.
// QEMU installs under several names (qemu-system-x86_64 and the .exe variant),
// so the basename is matched case-insensitively.
func qemuImageName(image string) bool {
	return strings.Contains(strings.ToLower(filepath.Base(image)), "qemu")
}

// pidfilePath is the QEMU-written PID file inside the VM directory.
func (p *QemuProvider) pidfilePath(metadata *vmMetadata) string {
	return filepath.Join(filepath.Dir(metadata.State.DiskPath), "qemu.pid")
}

// readPidfileInDir returns the PID recorded in dir/qemu.pid, or 0 when the
// file is missing or unreadable.
func readPidfileInDir(dir string) int {
	data, err := os.ReadFile(filepath.Join(dir, "qemu.pid"))
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 0 {
		return 0
	}
	return pid
}

// hasLiveQemuProcess reports whether this VM still has a live QEMU, either
// through the reconciled PID or through the pidfile left by a launch that
// crashed before its PID was persisted.
func (p *QemuProvider) hasLiveQemuProcess(metadata *vmMetadata) bool {
	if metadata.State.PID > 0 && processIdentityAlive(metadata.State.PID, metadata.State.ProcessStartTicks) {
		return true
	}
	if pid := readPidfileInDir(filepath.Dir(metadata.State.DiskPath)); pid > 0 && processAlive(pid) {
		return true
	}
	return false
}

// removePidfile deletes qemu.pid, ignoring a missing file.
func (p *QemuProvider) removePidfile(metadata *vmMetadata) {
	if err := os.Remove(p.pidfilePath(metadata)); err != nil && !errors.Is(err, os.ErrNotExist) {
		p.config.Logger.Warn("remove qemu pidfile", "vm", metadata.Spec.ID, "error", err)
	}
}

// removePidfileIfProcessGone deletes qemu.pid only when it no longer names a
// live process. A pidfile that still points at a live process is the only
// recovery record for a launch whose PID was never persisted, so it is kept.
func (p *QemuProvider) removePidfileIfProcessGone(metadata *vmMetadata) {
	dir := filepath.Dir(metadata.State.DiskPath)
	if pid := readPidfileInDir(dir); pid > 0 && processAlive(pid) {
		return
	}
	p.removePidfile(metadata)
}

func validateSpec(spec VmSpec) error {
	if _, err := spec.EffectiveOsFamily(); err != nil {
		return err
	}
	if !vmIDPattern.MatchString(spec.ID) {
		return fmt.Errorf("%w: invalid vm id %q", ErrInvalidSpec, spec.ID)
	}
	if spec.BaseImagePath == "" {
		return fmt.Errorf("%w: base image is required", ErrInvalidSpec)
	}
	if _, err := os.Stat(spec.BaseImagePath); err != nil {
		return fmt.Errorf("%w: base image: %v", ErrInvalidSpec, err)
	}
	if spec.CPUCount < 1 || spec.CPUCount > 32 {
		return fmt.Errorf("%w: cpu count must be 1..32", ErrInvalidSpec)
	}
	if spec.MemoryMB < 512 || spec.MemoryMB > 65536 {
		return fmt.Errorf("%w: memory must be 512..65536 MB", ErrInvalidSpec)
	}
	if spec.DiskSizeGB < 1 || spec.DiskSizeGB > 2048 {
		return fmt.Errorf("%w: disk size must be 1..2048 GB", ErrInvalidSpec)
	}
	if spec.VNCDisplay < 0 || spec.VNCDisplay > 30 {
		return fmt.Errorf("%w: vnc display must be 0..30", ErrInvalidSpec)
	}
	ports := []struct {
		name  string
		value int
	}{
		{"qmp", spec.QMPPort},
		{"ssh", spec.SSHHostPort},
		{"guest", spec.GuestHostPort},
		{"worker", spec.WorkerHostPort},
	}
	if spec.VNCDisplay > 0 {
		ports = append(ports, struct {
			name  string
			value int
		}{"vnc", 5900 + spec.VNCDisplay})
	}
	seen := map[int]string{}
	for _, port := range ports {
		if port.value == 0 {
			continue
		}
		if port.value < 1 || port.value > 65535 {
			return fmt.Errorf("%w: %s port must be 1..65535", ErrInvalidSpec, port.name)
		}
		if previous, ok := seen[port.value]; ok {
			return fmt.Errorf("%w: %s and %s use the same host port %d", ErrInvalidSpec, previous, port.name, port.value)
		}
		seen[port.value] = port.name
	}
	return nil
}

func (p *QemuProvider) vmDir(vmID string) (string, error) {
	if !vmIDPattern.MatchString(vmID) {
		return "", fmt.Errorf("%w: invalid vm id %q", ErrInvalidSpec, vmID)
	}
	return filepath.Join(p.config.StorageRoot, vmID), nil
}

func (p *QemuProvider) load(vmID string) (*vmMetadata, error) {
	dir, err := p.vmDir(vmID)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(filepath.Join(dir, metadataFilename))
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("read vm metadata: %w", err)
	}
	var metadata vmMetadata
	if err := json.Unmarshal(data, &metadata); err != nil {
		return nil, fmt.Errorf("decode vm metadata: %w", err)
	}
	return &metadata, nil
}

func (p *QemuProvider) save(metadata *vmMetadata) error {
	dir, err := p.vmDir(metadata.Spec.ID)
	if err != nil {
		return err
	}
	metadata.State.UpdatedAt = time.Now().UTC()
	data, err := json.MarshalIndent(metadata, "", "  ")
	if err != nil {
		return err
	}
	temporary := filepath.Join(dir, metadataFilename+".tmp")
	if err := os.WriteFile(temporary, data, 0o600); err != nil {
		return err
	}
	return os.Rename(temporary, filepath.Join(dir, metadataFilename))
}

func freePort() (int, error) {
	listener, err := net.Listen("tcp", net.JoinHostPort(hostLoopbackAlias, "0"))
	if err != nil {
		return 0, err
	}
	defer listener.Close()
	return listener.Addr().(*net.TCPAddr).Port, nil
}

type vmResources struct {
	// ports maps every reserved host TCP port to the role that owns it. QMP,
	// SSH, Guest, Worker and VNC share one namespace: otherwise an explicit
	// guest port could silently collide with another VM's QMP port.
	ports       map[int]string
	vncDisplays map[int]bool
}

func newVMResources() vmResources {
	return vmResources{ports: map[int]string{}, vncDisplays: map[int]bool{}}
}

func (r vmResources) reserve(port int, role string) error {
	if previous, ok := r.ports[port]; ok {
		return fmt.Errorf("%w: %s port %d is already reserved by %s", ErrInvalidSpec, role, port, previous)
	}
	r.ports[port] = role
	return nil
}

func vncPort(display int) int {
	return 5900 + display
}

// usedVmResources reads the persisted metadata of every VM. Ports and VNC
// displays must be reserved across VMs, not only checked against the OS:
// freePort closes its probe listener immediately, and a stopped VM's ports are
// not bound yet. Unreadable metadata is not skipped silently: a VM whose ports
// cannot be inspected may still own them, so allocation fails closed.
func (p *QemuProvider) usedVmResources() (vmResources, error) {
	used := newVMResources()
	entries, err := os.ReadDir(p.config.StorageRoot)
	if err != nil {
		return used, fmt.Errorf("read vm storage root %s: %w", p.config.StorageRoot, err)
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		metadata, err := p.load(entry.Name())
		if errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			return used, fmt.Errorf("inspect reserved resources of %s: %w", entry.Name(), err)
		}
		roles := []struct {
			name string
			port int
		}{
			{"qmp", metadata.Spec.QMPPort},
			{"ssh", metadata.Spec.SSHHostPort},
			{"guest", metadata.Spec.GuestHostPort},
			{"worker", metadata.Spec.WorkerHostPort},
		}
		for _, role := range roles {
			if role.port <= 0 {
				continue
			}
			if err := used.reserve(role.port, metadata.Spec.ID+" "+role.name); err != nil {
				return used, err
			}
		}
		// Display 0 is the legacy "unset" sentinel. New allocations start at 1.
		if metadata.Spec.VNCDisplay > 0 {
			used.vncDisplays[metadata.Spec.VNCDisplay] = true
			if err := used.reserve(vncPort(metadata.Spec.VNCDisplay), metadata.Spec.ID+" vnc"); err != nil {
				return used, err
			}
		}
	}
	return used, nil
}

func allocatePort(used vmResources) (int, error) {
	for attempts := 0; attempts < 100; attempts++ {
		port, err := freePort()
		if err != nil {
			return 0, err
		}
		if _, taken := used.ports[port]; !taken {
			return port, nil
		}
	}
	return 0, fmt.Errorf("could not allocate an unused loopback port")
}

func freeVNCDisplay(used vmResources) (int, error) {
	for display := 1; display <= 30; display++ {
		if used.vncDisplays[display] {
			continue
		}
		port := vncPort(display)
		if _, taken := used.ports[port]; taken {
			continue
		}
		address := net.JoinHostPort(hostLoopbackAlias, strconv.Itoa(port))
		listener, err := net.Listen("tcp", address)
		if err == nil {
			_ = listener.Close()
			return display, nil
		}
	}
	return 0, fmt.Errorf("no free loopback VNC display in 1..30")
}

func (p *QemuProvider) CreateVm(ctx context.Context, spec VmSpec) (VmState, error) {
	if err := validateSpec(spec); err != nil {
		return VmState{}, err
	}
	unlock, err := p.locks.Lock(ctx, spec.ID)
	if err != nil {
		return VmState{}, err
	}
	defer unlock()
	unlockResources, err := p.resourceLock.Lock(ctx, "vm-resources")
	if err != nil {
		return VmState{}, err
	}
	defer unlockResources()
	dir, err := p.vmDir(spec.ID)
	if err != nil {
		return VmState{}, err
	}
	if _, err := os.Stat(filepath.Join(dir, metadataFilename)); err == nil {
		return VmState{}, ErrAlreadyExists
	}
	createdDir := false
	if _, statErr := os.Stat(dir); errors.Is(statErr, os.ErrNotExist) {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return VmState{}, fmt.Errorf("create vm directory: %w", err)
		}
		createdDir = true
	} else if statErr != nil {
		return VmState{}, fmt.Errorf("inspect vm directory: %w", statErr)
	}
	defer func() {
		if !createdDir {
			return
		}
		// Any failure before vm.json is committed must not leave a directory
		// that the list endpoint skips and no VM operation can ever delete.
		if _, err := os.Stat(filepath.Join(dir, metadataFilename)); errors.Is(err, os.ErrNotExist) {
			_ = os.RemoveAll(dir)
		}
	}()

	used, err := p.usedVmResources()
	if err != nil {
		return VmState{}, err
	}
	allocate := func(name string, value int) error {
		if value == 0 {
			port, allocErr := allocatePort(used)
			if allocErr != nil {
				return fmt.Errorf("allocate %s port: %w", name, allocErr)
			}
			value = port
		}
		if err := used.reserve(value, name); err != nil {
			return err
		}
		switch name {
		case "qmp":
			spec.QMPPort = value
		case "ssh":
			spec.SSHHostPort = value
		case "guest":
			spec.GuestHostPort = value
		case "worker":
			spec.WorkerHostPort = value
		}
		return nil
	}
	for _, role := range []struct {
		name  string
		value int
	}{
		{"qmp", spec.QMPPort},
		{"ssh", spec.SSHHostPort},
		{"guest", spec.GuestHostPort},
		{"worker", spec.WorkerHostPort},
	} {
		if err := allocate(role.name, role.value); err != nil {
			return VmState{}, err
		}
	}
	if spec.VNCDisplay == 0 {
		spec.VNCDisplay, err = freeVNCDisplay(used)
		if err != nil {
			return VmState{}, err
		}
	}
	if err := used.reserve(vncPort(spec.VNCDisplay), "vnc"); err != nil {
		return VmState{}, err
	}
	used.vncDisplays[spec.VNCDisplay] = true

	diskPath := filepath.Join(dir, "disk.qcow2")
	// On Windows, QEMU cannot open non-ASCII paths. qemu-img itself handles
	// them, but the backing file name written into the qcow2 is later opened by
	// QEMU, so both the backing image and the overlay path must be converted to
	// an ASCII short path or junction before qemu-img creates the overlay.
	baseImagePath, err := resolveQemuPathDefault(spec.BaseImagePath)
	if err != nil {
		return VmState{}, fmt.Errorf("prepare QEMU base image path: %w", err)
	}
	overlayPath, err := resolveQemuPathDefault(diskPath)
	if err != nil {
		return VmState{}, fmt.Errorf("prepare QEMU overlay path: %w", err)
	}
	command := exec.CommandContext(ctx, p.config.ImageBinary,
		"create", "-f", "qcow2", "-F", "qcow2", "-b", baseImagePath, overlayPath,
		strconv.Itoa(spec.DiskSizeGB)+"G")
	if output, err := command.CombinedOutput(); err != nil {
		return VmState{}, fmt.Errorf("create qcow2 overlay: %w: %s", err, strings.TrimSpace(string(output)))
	}

	if spec.UUID == "" {
		spec.UUID, err = newVMUUID()
		if err != nil {
			return VmState{}, err
		}
	}

	credentials, err := loadVMCredentials(dir)
	if err != nil {
		return VmState{}, fmt.Errorf("prepare vm tls credentials: %w", err)
	}

	metadata := &vmMetadata{
		Spec:      spec,
		CreatedAt: time.Now().UTC(),
		State: VmState{
			ID:             spec.ID,
			PowerState:     PowerStopped,
			Transport:      defaultTransport(),
			QMPPort:        spec.QMPPort,
			SSHHostPort:    spec.SSHHostPort,
			GuestHostPort:  spec.GuestHostPort,
			WorkerHostPort: spec.WorkerHostPort,
			ConsoleURL:     consoleURL(spec, credentials),
			DiskPath:       diskPath,
			GuestHealth:    "unknown",
		},
	}
	if err := p.save(metadata); err != nil {
		return VmState{}, fmt.Errorf("save vm metadata: %w", err)
	}
	return metadata.State, nil
}

func buildQemuArgs(metadata *vmMetadata, accelerator string, cpuModel string) ([]string, error) {
	return buildQemuArgsWithResolver(metadata, accelerator, cpuModel, resolveQemuPathDefault)
}

// windowsCPUModel keeps the WHPX-verified qemu64 baseline but exposes the
// instruction sets required by current Windows client/server images. Modern
// Windows refuses to boot without SSE4.2/POPCNT on x86-64.
func windowsCPUModel(cpuModel string) string {
	if strings.Contains(cpuModel, ",") {
		return cpuModel
	}
	return cpuModel + ",+ssse3,+sse4.1,+sse4.2,+popcnt"
}

func buildQemuArgsWithResolver(metadata *vmMetadata, accelerator string, cpuModel string, resolve func(string) (string, error)) ([]string, error) {
	spec := metadata.Spec
	osFamily, err := spec.EffectiveOsFamily()
	if err != nil {
		return nil, err
	}
	state := metadata.State
	vmDir := filepath.Dir(state.DiskPath)
	diskPath, err := resolve(state.DiskPath)
	if err != nil {
		return nil, fmt.Errorf("overlay disk: %w", err)
	}
	consolePath, err := resolve(filepath.Join(vmDir, "console.log"))
	if err != nil {
		return nil, fmt.Errorf("serial console: %w", err)
	}
	pidPath, err := resolve(filepath.Join(vmDir, "qemu.pid"))
	if err != nil {
		return nil, fmt.Errorf("pid file: %w", err)
	}
	guestCPU := cpuModel
	if osFamily == OsWindows {
		guestCPU = windowsCPUModel(cpuModel)
	}
	args := []string{
		"-name", "agent-in-box-" + spec.ID,
		"-machine", "q35",
		"-accel", accelerator + ",kernel-irqchip=off",
		"-cpu", guestCPU,
		"-smp", strconv.Itoa(spec.CPUCount),
		"-m", strconv.Itoa(spec.MemoryMB),
	}
	if spec.UUID != "" {
		// Pinning the machine UUID makes query-uuid a stable identity check.
		args = append(args, "-uuid", spec.UUID)
	}
	if osFamily == OsLinux && spec.ProvisioningURL != "" {
		if strings.ContainsAny(spec.ProvisioningURL, ",\r\n") {
			return nil, fmt.Errorf("%w: provisioning URL contains unsupported characters", ErrInvalidSpec)
		}
		// cloud-init's NoCloud datasource reads ds=nocloud-net;s=<url> from the
		// DMI system serial. This keeps per-VM bootstrap secrets out of disk
		// images and avoids generating a seed ISO on the host.
		args = append(args, "-smbios", "type=1,serial=ds=nocloud-net;s="+spec.ProvisioningURL)
	}
	if osFamily == OsWindows {
		// A stock Windows image has no virtio-block driver. IDE/AHCI works on
		// q35 out of the box and keeps the golden image free of third-party
		// drivers; e1000 is also inbox on supported Windows versions.
		args = append(args, "-drive", "file="+qemuOptionValue(diskPath)+",if=ide,format=qcow2")
		if spec.SeedImagePath != "" {
			seedPath, err := resolve(spec.SeedImagePath)
			if err != nil {
				return nil, fmt.Errorf("seed image: %w", err)
			}
			args = append(args, "-drive", "file="+qemuOptionValue(seedPath)+",if=ide,media=cdrom,format=raw,readonly=on")
		}
		if spec.Desktop {
			// Standard VGA uses the Windows inbox display driver. xHCI plus
			// usb-tablet provides absolute pointer input for noVNC and the
			// Windows Guest Agent without requiring virtio input drivers.
			args = append(args, "-vga", "std", "-device", "qemu-xhci", "-device", "usb-tablet")
		}
		// Server edition (Desktop == false) attaches no display adapter, GPU or
		// pointer device; only the serial console and the VNC listener remain.
	} else {
		args = append(args, "-drive", "file="+qemuOptionValue(diskPath)+",if=virtio,format=qcow2")
		if spec.SeedImagePath != "" {
			seedPath, err := resolve(spec.SeedImagePath)
			if err != nil {
				return nil, fmt.Errorf("seed image: %w", err)
			}
			args = append(args, "-drive", "file="+qemuOptionValue(seedPath)+",if=virtio,media=cdrom,format=raw,readonly=on")
		}
		if spec.Desktop {
			// Remove the default std VGA: leaving it beside virtio-gpu made Xorg
			// abort with "Cannot run in framebuffer mode". virtio-tablet provides
			// absolute pointer input without requiring a q35 USB controller.
			args = append(args, "-vga", "none", "-device", "virtio-gpu-pci", "-device", "virtio-tablet-pci")
		}
		// Server edition (Desktop == false) adds no -vga, virtio-gpu or
		// pointer device; the guest boots headless with -display none.
	}
	network := fmt.Sprintf("user,id=n0,hostfwd=tcp:%s:%d-:22", hostLoopbackAlias, spec.SSHHostPort)
	if spec.GuestHostPort > 0 {
		network += fmt.Sprintf(",hostfwd=tcp:%s:%d-:7611", hostLoopbackAlias, spec.GuestHostPort)
	}
	if spec.WorkerHostPort > 0 {
		network += fmt.Sprintf(",hostfwd=tcp:%s:%d-:7612", hostLoopbackAlias, spec.WorkerHostPort)
	}
	args = append(args, "-netdev", network)
	if osFamily == OsWindows {
		args = append(args, "-device", "e1000,netdev=n0")
	} else {
		args = append(args, "-device", "virtio-net-pci,netdev=n0")
	}
	// No local QEMU window in either edition. Only desktop VMs expose the VNC
	// listener below; a server-edition VM has no display, so it has no console
	// to attach to and must not open a VNC socket.
	args = append(args, "-display", "none")
	if spec.Desktop && (state.Transport == transportUnix || state.Transport == transportTLS) {
		// VNC is TLS-protected on every platform so no unauthenticated console
		// listener exists. The control plane terminates VeNCrypt and enforces the
		// Lease before forwarding input.
		tlsDir, err := resolve(credentialsDir(vmDir))
		if err != nil {
			return nil, fmt.Errorf("tls credentials directory: %w", err)
		}
		args = append(args,
			"-object", "tls-creds-x509,id=vnc-tls0,dir="+qemuOptionValue(tlsDir)+",endpoint=server,verify-peer=on",
			"-vnc", fmt.Sprintf(
				"%s:%d,tls-creds=vnc-tls0,share=force-shared",
				hostLoopbackAlias, spec.VNCDisplay,
			),
		)
	} else if spec.Desktop {
		args = append(args,
			"-vnc", fmt.Sprintf("%s:%d,share=force-shared", hostLoopbackAlias, spec.VNCDisplay),
		)
	}
	switch state.Transport {
	case transportTLS:
		tlsDir, err := resolve(credentialsDir(vmDir))
		if err != nil {
			return nil, fmt.Errorf("tls credentials directory: %w", err)
		}
		args = append(args,
			"-object", "tls-creds-x509,id=qmp-tls0,dir="+qemuOptionValue(tlsDir)+",endpoint=server,verify-peer=on",
			"-chardev", fmt.Sprintf(
				"socket,id=qmp0,host=%s,port=%d,server=on,wait=off,tls-creds=qmp-tls0",
				hostLoopbackAlias, spec.QMPPort,
			),
			"-qmp", "chardev=qmp0",
		)
	case transportUnix:
		qmpSocket, err := resolve(filepath.Join(vmDir, "qmp.sock"))
		if err != nil {
			return nil, fmt.Errorf("qmp socket path: %w", err)
		}
		args = append(args, "-qmp", "unix:"+qemuOptionValue(qmpSocket)+",server=on,wait=off")
	default:
		args = append(args, "-qmp", fmt.Sprintf("tcp:%s:%d,server,nowait", hostLoopbackAlias, spec.QMPPort))
	}
	args = append(args,
		"-serial", "file:"+qemuOptionValue(consolePath),
		"-pidfile", pidPath,
	)
	return args, nil
}

func (p *QemuProvider) qmpAddress(metadata *vmMetadata) string {
	return net.JoinHostPort(hostLoopbackAlias, strconv.Itoa(metadata.Spec.QMPPort))
}

// queryUUID asks QEMU for its machine UUID. Callers compare it with the
// persisted value before they issue any state-changing command.
func queryUUID(ctx context.Context, client *qmp.Client) (string, error) {
	var result struct {
		UUID string `json:"UUID"`
	}
	if err := client.Execute(ctx, "query-uuid", nil, &result); err != nil {
		return "", err
	}
	return strings.ToLower(strings.TrimSpace(result.UUID)), nil
}

// verifyQMPIdentity fails closed when the QMP peer is not the VM recorded in
// metadata. Legacy metadata without a UUID adopts the reported one only when
// the caller explicitly allows it, which is limited to first-start migration.
func (p *QemuProvider) verifyQMPIdentity(ctx context.Context, client *qmp.Client, metadata *vmMetadata) error {
	reported, err := queryUUID(ctx, client)
	if err != nil {
		return fmt.Errorf("%w: query vm uuid: %v", ErrQmpUnavailable, err)
	}
	if metadata.Spec.UUID == "" {
		if reported == "" {
			return fmt.Errorf("%w: qemu reported no machine uuid", ErrQmpUnavailable)
		}
		metadata.Spec.UUID = reported
		return nil
	}
	if reported != strings.ToLower(metadata.Spec.UUID) {
		return fmt.Errorf(
			"%w: qmp peer uuid %q does not match vm %q",
			ErrQmpUnavailable, reported, metadata.Spec.UUID,
		)
	}
	return nil
}

// adoptPidfile recovers the crash window between QEMU start and persisting the
// new PID. It only adopts a PID that is alive, is a QEMU image and answers QMP
// with this VM's UUID; otherwise metadata is left untouched for the normal
// reconciliation path.
func (p *QemuProvider) adoptPidfile(ctx context.Context, metadata *vmMetadata) bool {
	dir := filepath.Dir(metadata.State.DiskPath)
	data, err := os.ReadFile(filepath.Join(dir, "qemu.pid"))
	if err != nil {
		return false
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 0 || pid == metadata.State.PID {
		return false
	}
	if !processAlive(pid) {
		return false
	}
	if image, imageErr := processImage(pid); imageErr != nil ||
		!strings.Contains(strings.ToLower(filepath.Base(image)), "qemu") {
		return false
	}
	qmpCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	client, err := p.qmpDial(qmpCtx, metadata)
	if err != nil {
		return false
	}
	defer client.Close()
	if err := p.verifyQMPIdentity(qmpCtx, client, metadata); err != nil {
		return false
	}
	metadata.State.PID = pid
	if ticks, ticksErr := processStartTicks(pid); ticksErr == nil {
		metadata.State.ProcessStartTicks = ticks
	}
	if metadata.State.LaunchID == "" {
		if launchID, launchErr := newLaunchID(); launchErr == nil {
			metadata.State.LaunchID = launchID
		}
	}
	metadata.State.PowerState = PowerStarting
	metadata.State.LastError = ""
	return true
}

func (p *QemuProvider) failStart(metadata *vmMetadata, err error) (VmState, error) {
	metadata.State.PowerState = PowerError
	metadata.State.LastError = err.Error()
	_ = p.save(metadata)
	return metadata.State, err
}

// killAndWait force-terminates a launch and waits until the exact process is
// gone. It never reports success for a process that might still own the disk.
func (p *QemuProvider) killAndWait(pid int, startTicks uint64) error {
	// Refuse to signal a PID that no longer matches the recorded creation
	// time. On Linux the platform layer additionally pins the process via
	// pidfd before sending the signal.
	if startTicks > 0 && !processIdentityAlive(pid, startTicks) {
		return nil
	}
	if err := killProcess(pid); err != nil {
		// The process may have exited between the identity check and the
		// signal attempt. If it is gone the stop succeeded; anything else is a
		// real failure and must still fail closed.
		if !processIdentityAlive(pid, startTicks) {
			return nil
		}
		return err
	}
	deadline := time.Now().Add(30 * time.Second)
	for processIdentityAlive(pid, startTicks) && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
	}
	if processIdentityAlive(pid, startTicks) {
		return fmt.Errorf("qemu process %d did not exit after SIGKILL", pid)
	}
	return nil
}

// failStartCleanup records a startup failure and terminates the half-started
// process. Leaving it running while reporting error would let a later StartVm
// believe the VM is stopped and launch a second QEMU on the same overlay.
func (p *QemuProvider) failStartCleanup(metadata *vmMetadata, err error) (VmState, error) {
	if metadata.State.PID > 0 {
		if killErr := p.killAndWait(metadata.State.PID, metadata.State.ProcessStartTicks); killErr != nil {
			metadata.State.PowerState = PowerError
			metadata.State.LastError = fmt.Sprintf("%v; cleanup failed: %v", err, killErr)
			_ = p.save(metadata)
			return metadata.State, fmt.Errorf("%w: cleanup failed: %v", err, killErr)
		}
		metadata.State.PID = 0
		metadata.State.LaunchID = ""
		metadata.State.ProcessStartTicks = 0
	}
	metadata.State.PowerState = PowerError
	metadata.State.LastError = err.Error()
	_ = p.save(metadata)
	return metadata.State, err
}

func (p *QemuProvider) StartVm(ctx context.Context, vmID string) (VmState, error) {
	unlock, err := p.locks.Lock(ctx, vmID)
	if err != nil {
		return VmState{}, err
	}
	defer unlock()

	metadata, err := p.load(vmID)
	if err != nil {
		return VmState{}, err
	}
	if metadata.Spec.UUID == "" {
		// A VM created before UUID pinning has no identity yet. Generate one now
		// so the next launch can be verified; the running-process branch below
		// adopts the UUID that QEMU already reports.
		if metadata.Spec.UUID, err = newVMUUID(); err != nil {
			return p.failStart(metadata, err)
		}
	}
	if metadata.State.PID == 0 || !processIdentityAlive(metadata.State.PID, metadata.State.ProcessStartTicks) {
		// Recover a start that crashed between launching QEMU and persisting the
		// new PID. Only a verified QMP peer with this VM's UUID is adopted.
		if p.adoptPidfile(ctx, metadata) {
			if err := p.save(metadata); err != nil {
				return VmState{}, fmt.Errorf("save recovered vm metadata: %w", err)
			}
		}
	}
	if metadata.State.PID > 0 && processIdentityAlive(metadata.State.PID, metadata.State.ProcessStartTicks) {
		qmpCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		if client, err := p.qmpDial(qmpCtx, metadata); err == nil {
			identityErr := p.verifyQMPIdentity(qmpCtx, client, metadata)
			var status qmp.Status
			var queryErr error
			if identityErr == nil {
				status, queryErr = client.QueryStatus(qmpCtx)
			}
			_ = client.Close()
			if identityErr != nil {
				return VmState{}, identityErr
			}
			if queryErr == nil {
				switch status.Status {
				case "running":
					metadata.State.PowerState = PowerRunning
				case "suspended", "paused":
					metadata.State.PowerState = PowerSuspended
				default:
					return VmState{}, fmt.Errorf("%w: existing qemu process is %s", ErrNotRunning, status.Status)
				}
				metadata.State.LastError = ""
				return metadata.State, p.save(metadata)
			}
		}
		return VmState{}, fmt.Errorf("%w: existing qemu process %d did not answer", ErrQmpUnavailable, metadata.State.PID)
	}

	// A pidfile process that is still alive but could not be adopted must block
	// the launch: a second QEMU would race the same overlay and QMP port. A
	// pidfile whose process is gone is stale state from a crashed launch and is
	// removed so it can never pin the VM in "starting" forever.
	if pidfilePID := p.readPidfile(metadata); pidfilePID > 0 {
		if processAlive(pidfilePID) {
			return VmState{}, fmt.Errorf(
				"%w: qemu pidfile process %d is alive but could not be adopted; refusing to start a second instance",
				ErrQmpUnavailable, pidfilePID,
			)
		}
		p.removePidfile(metadata)
	}

	if metadata.Spec.VNCDisplay == 0 {
		// Legacy metadata used 0 as "auto". Assign a persisted display that no
		// other VM currently reserves before QEMU binds port 5900.
		unlockResources, err := p.resourceLock.Lock(ctx, "vm-resources")
		if err != nil {
			return VmState{}, err
		}
		resources, usedErr := p.usedVmResources()
		if usedErr != nil {
			unlockResources()
			return p.failStart(metadata, usedErr)
		}
		display, displayErr := freeVNCDisplay(resources)
		if displayErr != nil {
			unlockResources()
			return p.failStart(metadata, displayErr)
		}
		metadata.Spec.VNCDisplay = display
		if err := p.save(metadata); err != nil {
			unlockResources()
			return p.failStart(metadata, err)
		}
		unlockResources()
	}

	// A stopped VM is migrated to the platform's secure transport before its
	// next launch. Legacy metadata is only tolerated while the old process is
	// still running (handled above).
	if metadata.State.Transport == transportLegacy {
		metadata.State.Transport = defaultTransport()
	}
	credentials, err := loadVMCredentials(filepath.Dir(metadata.State.DiskPath))
	if err != nil {
		return p.failStart(metadata, fmt.Errorf("prepare vm tls credentials: %w", err))
	}
	// The TLS identity is immutable for the lifetime of one launch. Build the
	// client config once here instead of re-reading four PEM files on every
	// poll iteration.
	var qmpTLSConfig *tls.Config
	if metadata.State.Transport == transportTLS {
		qmpTLSConfig, err = pinnedClientConfig(credentials)
		if err != nil {
			return p.failStart(metadata, fmt.Errorf("prepare qmp tls config: %w", err))
		}
	}
	metadata.State.ConsoleURL = consoleURL(metadata.Spec, credentials)
	if err := p.save(metadata); err != nil {
		return p.failStart(metadata, err)
	}
	if metadata.State.Transport == transportUnix && !p.hasLiveQemuProcess(metadata) {
		// QEMU refuses to bind a socket path that already exists; a crashed
		// previous launch may have left one behind. Never remove the socket
		// while a live QEMU could still use it as its only control path.
		_ = os.Remove(p.qmpSocketPath(metadata))
	}

	arguments, err := buildQemuArgs(metadata, p.config.Accelerator, p.config.CPUModel)
	if err != nil {
		return p.failStart(metadata, fmt.Errorf("prepare QEMU paths: %w", err))
	}
	// MSYS2 QEMU resolves VNC keymaps such as 'en-us' through its data
	// directory. Pin it explicitly so startup does not depend on the caller's
	// working directory (which may even be a UNC path under WSL).
	dataDir := filepath.Clean(filepath.Join(filepath.Dir(p.config.SystemBinary), "..", "share", "qemu"))
	if info, err := os.Stat(dataDir); err == nil && info.IsDir() {
		asciiDataDir, err := resolveQemuDirPathDefault(dataDir)
		if err != nil {
			return p.failStart(metadata, fmt.Errorf("prepare QEMU data directory: %w", err))
		}
		arguments = append(arguments, "-L", asciiDataDir)
	}
	qemuDir, err := resolveQemuDirPathDefault(filepath.Dir(metadata.State.DiskPath))
	if err != nil {
		return p.failStart(metadata, fmt.Errorf("prepare QEMU working directory: %w", err))
	}
	command := exec.Command(p.config.SystemBinary, arguments...)
	command.Dir = qemuDir
	configureDetachedProcess(command)
	stderr, err := os.Create(filepath.Join(filepath.Dir(metadata.State.DiskPath), "qemu-stderr.log"))
	if err != nil {
		return VmState{}, fmt.Errorf("create qemu stderr log: %w", err)
	}
	defer stderr.Close()
	command.Stdout = stderr
	command.Stderr = stderr
	launchID, err := newLaunchID()
	if err != nil {
		return VmState{}, err
	}
	// Persist the launch intent before the process exists. A crash between
	// fork and the PID write then leaves a `starting` record with a LaunchID,
	// which makes stopped-only operations fail closed instead of deleting a
	// disk that a live QEMU may still own.
	metadata.State.LaunchID = launchID
	metadata.State.PowerState = PowerStarting
	metadata.State.LastError = ""
	metadata.State.PID = 0
	if err := p.save(metadata); err != nil {
		return p.failStart(metadata, fmt.Errorf("save launch intent: %w", err))
	}
	if err := command.Start(); err != nil {
		metadata.State.PowerState = PowerError
		metadata.State.LastError = err.Error()
		_ = p.save(metadata)
		return VmState{}, fmt.Errorf("start qemu: %w", err)
	}
	metadata.State.PID = command.Process.Pid
	metadata.State.PowerState = PowerStarting
	metadata.State.LastError = ""
	if ticks, ticksErr := processStartTicks(command.Process.Pid); ticksErr == nil {
		metadata.State.ProcessStartTicks = ticks
	}
	if err := p.save(metadata); err != nil {
		// Never leave an unpersisted QEMU child running: a later StartVm would
		// launch a second process on the same overlay, and DeleteVm would treat
		// the running disk as stoppable.
		_ = command.Process.Kill()
		_ = command.Wait()
		return VmState{}, fmt.Errorf("save vm metadata after starting qemu: %w", err)
	}
	go p.reapQemuProcess(vmID, command.Process.Pid, metadata.State.LaunchID, command)

	deadline := time.Now().Add(45 * time.Second)
	for time.Now().Before(deadline) {
		if !processIdentityAlive(metadata.State.PID, metadata.State.ProcessStartTicks) {
			metadata.State.PowerState = PowerError
			metadata.State.LastError = "qemu exited before QMP became available"
			_ = p.save(metadata)
			return metadata.State, fmt.Errorf("qemu exited during startup")
		}
		dialCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		client, err := p.qmpDialWithTLS(dialCtx, metadata, qmpTLSConfig)
		if err == nil {
			identityErr := p.verifyQMPIdentity(dialCtx, client, metadata)
			var queryErr error
			if identityErr == nil {
				_, queryErr = client.QueryStatus(dialCtx)
			}
			_ = client.Close()
			if queryErr == nil && identityErr == nil {
				cancel()
				metadata.State.PowerState = PowerRunning
				return metadata.State, p.save(metadata)
			}
			if identityErr != nil {
				cancel()
				// The QMP endpoint belongs to a different VM. Never drive it.
				return p.failStartCleanup(metadata, identityErr)
			}
		}
		cancel()
		select {
		case <-ctx.Done():
			return p.failStartCleanup(metadata, ctx.Err())
		case <-time.After(500 * time.Millisecond):
		}
	}
	return p.failStartCleanup(metadata, ErrQmpUnavailable)
}

// reapQemuProcess waits for the child so a clean guest power-off cannot leave a
// zombie process whose PID still passes processAlive(). It also persists the
// exit so a later GetVmState/StartVm does not need to race QMP.
func (p *QemuProvider) reapQemuProcess(vmID string, pid int, launchID string, command *exec.Cmd) {
	waitErr := command.Wait()

	// The reaper has no caller context. Bound its wait so a stuck lifecycle
	// operation cannot block exit recording forever; a later reconciliation
	// will observe the finished process through the pidfile/identity check.
	lockCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	unlock, err := p.locks.Lock(lockCtx, vmID)
	if err != nil {
		p.config.Logger.Warn("record qemu exit without vm lock", "vm", vmID, "error", err)
		return
	}
	defer unlock()
	metadata, err := p.load(vmID)
	if err != nil || metadata.State.PID != pid {
		return
	}
	// A restart may reuse the PID before this reaper runs. Only the launch that
	// this reaper actually waited for may update the persisted state.
	if launchID != "" && metadata.State.LaunchID != "" && metadata.State.LaunchID != launchID {
		return
	}
	metadata.State.PID = 0
	metadata.State.LaunchID = ""
	metadata.State.ProcessStartTicks = 0
	metadata.State.GuestHealth = "unknown"
	if metadata.State.PowerState == PowerStopping || metadata.State.PowerState == PowerStopped {
		metadata.State.PowerState = PowerStopped
		metadata.State.LastError = ""
	} else {
		metadata.State.PowerState = PowerError
		metadata.State.LastError = "qemu exited unexpectedly"
		if waitErr != nil {
			metadata.State.LastError = fmt.Sprintf("qemu exited: %v", waitErr)
		}
	}
	if saveErr := p.save(metadata); saveErr != nil {
		p.config.Logger.Warn("persist qemu exit", "vm", vmID, "error", saveErr)
	}
	_ = os.Remove(p.qmpSocketPath(metadata))
}

func (p *QemuProvider) StopVm(ctx context.Context, vmID string, mode string) (VmState, error) {
	if mode != "graceful" && mode != "force" {
		return VmState{}, fmt.Errorf("%w: stop mode must be graceful or force", ErrInvalidSpec)
	}
	unlock, err := p.locks.Lock(ctx, vmID)
	if err != nil {
		return VmState{}, err
	}
	defer unlock()

	metadata, err := p.load(vmID)
	if err != nil {
		return VmState{}, err
	}
	if metadata.State.PID == 0 || !processIdentityAlive(metadata.State.PID, metadata.State.ProcessStartTicks) {
		// A recycled PID is not this VM's QEMU. Clear the stale identity rather
		// than treating an unrelated process as a running VM.
		metadata.State.PID = 0
		metadata.State.LaunchID = ""
		metadata.State.ProcessStartTicks = 0
		metadata.State.PowerState = PowerStopped
		metadata.State.GuestHealth = "unknown"
		p.removePidfileIfProcessGone(metadata)
		return metadata.State, p.save(metadata)
	}

	pid := metadata.State.PID
	metadata.State.PowerState = PowerStopping
	if err := p.save(metadata); err != nil {
		return VmState{}, err
	}

	qmpCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	client, qmpErr := p.qmpDial(qmpCtx, metadata)
	if qmpErr == nil {
		if identityErr := p.verifyQMPIdentity(qmpCtx, client, metadata); identityErr != nil {
			_ = client.Close()
			cancel()
			return p.failStop(metadata, identityErr)
		}
		if mode == "graceful" {
			qmpErr = client.SystemPowerdown(qmpCtx)
		} else {
			qmpErr = client.Quit(qmpCtx)
		}
		_ = client.Close()
	}
	cancel()
	if qmpErr != nil && mode == "graceful" {
		p.config.Logger.Warn("graceful qmp shutdown failed; forcing process stop", "vm", vmID, "error", qmpErr)
	}

	deadline := time.Now().Add(75 * time.Second)
	if mode == "force" {
		deadline = time.Now().Add(10 * time.Second)
	}
	for processIdentityAlive(pid, metadata.State.ProcessStartTicks) && time.Now().Before(deadline) {
		// The caller's stop timeout is shorter than the internal graceful+kill
		// budget. Return the moment it expires instead of continuing to hold
		// the VM lock for another attempt that the HTTP client already gave up on.
		select {
		case <-ctx.Done():
			return p.failStop(metadata, fmt.Errorf(
				"qemu process %d did not exit before the stop deadline: %w", pid, ctx.Err(),
			))
		case <-time.After(500 * time.Millisecond):
		}
	}
	if processIdentityAlive(pid, metadata.State.ProcessStartTicks) {
		// A signal is not an exit. Wait for the process to actually disappear
		// before reporting stopped; otherwise a later Start/Delete could race a
		// dying QEMU that still owns the overlay.
		if err := p.killAndWait(pid, metadata.State.ProcessStartTicks); err != nil {
			return p.failStop(metadata, fmt.Errorf(
				"kill qemu process %d: %v; refusing to report stopped", pid, err,
			))
		}
	}
	metadata.State.PID = 0
	metadata.State.LaunchID = ""
	metadata.State.ProcessStartTicks = 0
	metadata.State.PowerState = PowerStopped
	metadata.State.GuestHealth = "unknown"
	metadata.State.LastError = ""
	p.removePidfileIfProcessGone(metadata)
	return metadata.State, p.save(metadata)
}

// failStop keeps the VM in stopping/error with the real failure recorded. It
// never claims the process is gone.
func (p *QemuProvider) failStop(metadata *vmMetadata, err error) (VmState, error) {
	metadata.State.PowerState = PowerStopping
	metadata.State.LastError = err.Error()
	_ = p.save(metadata)
	return metadata.State, err
}

func (p *QemuProvider) GetVmState(ctx context.Context, vmID string) (VmState, error) {
	unlock, err := p.locks.Lock(ctx, vmID)
	if err != nil {
		return VmState{}, err
	}
	defer unlock()

	metadata, err := p.load(vmID)
	if err != nil {
		return VmState{}, err
	}
	if metadata.State.PID == 0 && metadata.State.LaunchID != "" {
		// A launch intent is persisted but its process identity is not known.
		// That starting+LaunchID pair is what requireStopped uses to fail
		// closed, so the read path must not erase it or pretend the VM stopped.
		return metadata.State, nil
	}
	if metadata.State.PID == 0 {
		if metadata.State.PowerState == PowerStopped && metadata.State.LastError == "" &&
			metadata.State.GuestHealth == "unknown" {
			return metadata.State, nil
		}
		metadata.State.PowerState = PowerStopped
		metadata.State.LastError = ""
		metadata.State.GuestHealth = "unknown"
		return metadata.State, p.save(metadata)
	}
	if !processIdentityAlive(metadata.State.PID, metadata.State.ProcessStartTicks) {
		// The recorded process is really gone. This is a genuine reconcile, so
		// the stale identity is cleared and persisted.
		metadata.State.PID = 0
		metadata.State.LaunchID = ""
		metadata.State.ProcessStartTicks = 0
		metadata.State.PowerState = PowerStopped
		metadata.State.GuestHealth = "unknown"
		return metadata.State, p.save(metadata)
	}

	qmpCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	client, err := p.qmpDial(qmpCtx, metadata)
	if err != nil {
		// The caller still sees the error state, but one QMP hiccup must not be
		// persisted: the next read can recover without a stuck "error".
		metadata.State.PowerState = PowerError
		metadata.State.LastError = err.Error()
		return metadata.State, nil
	}
	defer client.Close()
	if err := p.verifyQMPIdentity(qmpCtx, client, metadata); err != nil {
		metadata.State.PowerState = PowerError
		metadata.State.LastError = err.Error()
		return metadata.State, nil
	}
	status, err := client.QueryStatus(qmpCtx)
	if err != nil {
		metadata.State.PowerState = PowerError
		metadata.State.LastError = err.Error()
		return metadata.State, nil
	}
	previousPower := metadata.State.PowerState
	previousError := metadata.State.LastError
	metadata.State.PowerState = powerStateFromQMP(status.Status)
	metadata.State.LastError = ""
	if metadata.State.PowerState == previousPower && metadata.State.LastError == previousError {
		// Nothing changed: a read must not rewrite vm.json.
		return metadata.State, nil
	}
	return metadata.State, p.save(metadata)
}

// PeekPersistedState returns the last persisted state without taking the VM
// lock and without reconciling it against QEMU. Listing uses it when a live
// reconciliation fails so that one slow or damaged VM cannot make the entire
// list omit a VM that still exists on disk.
func (p *QemuProvider) PeekPersistedState(ctx context.Context, vmID string) (VmState, error) {
	if err := ctx.Err(); err != nil {
		return VmState{}, err
	}
	metadata, err := p.load(vmID)
	if err != nil {
		return VmState{}, err
	}
	return metadata.State, nil
}

func powerStateFromQMP(status string) PowerState {
	switch status {
	case "running":
		return PowerRunning
	case "suspended", "paused":
		return PowerSuspended
	case "shutdown":
		return PowerStopped
	default:
		return PowerError
	}
}

// suspendClient opens one short-lived QMP connection for a state transition.
// It never forwards arbitrary commands: only query-status, stop and cont are
// reachable through this path.
func (p *QemuProvider) suspendClient(ctx context.Context, metadata *vmMetadata) (*qmp.Client, context.Context, context.CancelFunc, error) {
	qmpCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	client, err := p.qmpDial(qmpCtx, metadata)
	if err != nil {
		cancel()
		return nil, nil, nil, fmt.Errorf("%w: %v", ErrQmpUnavailable, err)
	}
	if err := p.verifyQMPIdentity(qmpCtx, client, metadata); err != nil {
		_ = client.Close()
		cancel()
		return nil, nil, nil, err
	}
	return client, qmpCtx, cancel, nil
}

// SuspendVm pauses vCPUs through the fixed QMP stop command. A VM that is
// already suspended is returned unchanged (idempotent); the command is only
// sent when query-status reports a running VM.
func (p *QemuProvider) SuspendVm(ctx context.Context, vmID string) (VmState, error) {
	unlock, err := p.locks.Lock(ctx, vmID)
	if err != nil {
		return VmState{}, err
	}
	defer unlock()

	metadata, err := p.load(vmID)
	if err != nil {
		return VmState{}, err
	}
	if metadata.State.PID == 0 || !processIdentityAlive(metadata.State.PID, metadata.State.ProcessStartTicks) {
		metadata.State.PID = 0
		metadata.State.LaunchID = ""
		metadata.State.ProcessStartTicks = 0
		metadata.State.PowerState = PowerStopped
		metadata.State.GuestHealth = "unknown"
		if err := p.save(metadata); err != nil {
			return VmState{}, err
		}
		return VmState{}, fmt.Errorf("%w: cannot suspend a stopped vm", ErrNotRunning)
	}

	client, qmpCtx, cancel, err := p.suspendClient(ctx, metadata)
	if err != nil {
		return p.failSuspendResume(metadata, err)
	}
	defer cancel()
	defer client.Close()

	status, err := client.QueryStatus(qmpCtx)
	if err != nil {
		return p.failSuspendResume(metadata, fmt.Errorf("%w: %v", ErrQmpUnavailable, err))
	}
	switch status.Status {
	case "suspended", "paused":
		metadata.State.PowerState = PowerSuspended
		metadata.State.LastError = ""
		return metadata.State, p.save(metadata)
	case "running":
		if err := client.Stop(qmpCtx); err != nil {
			return p.failSuspendResume(metadata, fmt.Errorf("pause qemu: %w", err))
		}
		metadata.State.PowerState = PowerSuspended
		metadata.State.LastError = ""
		return metadata.State, p.save(metadata)
	default:
		metadata.State.PowerState = powerStateFromQMP(status.Status)
		metadata.State.LastError = fmt.Sprintf("cannot suspend while qemu status is %q", status.Status)
		_ = p.save(metadata)
		return VmState{}, fmt.Errorf("%w: qemu status %s", ErrNotRunning, status.Status)
	}
}

// ResumeVm resumes vCPUs through the fixed QMP cont command. A VM that is
// already running is returned unchanged (idempotent); cont is only sent when
// query-status reports a suspended/paused VM.
func (p *QemuProvider) ResumeVm(ctx context.Context, vmID string) (VmState, error) {
	unlock, err := p.locks.Lock(ctx, vmID)
	if err != nil {
		return VmState{}, err
	}
	defer unlock()

	metadata, err := p.load(vmID)
	if err != nil {
		return VmState{}, err
	}
	if metadata.State.PID == 0 || !processIdentityAlive(metadata.State.PID, metadata.State.ProcessStartTicks) {
		metadata.State.PID = 0
		metadata.State.LaunchID = ""
		metadata.State.ProcessStartTicks = 0
		metadata.State.PowerState = PowerStopped
		metadata.State.GuestHealth = "unknown"
		if err := p.save(metadata); err != nil {
			return VmState{}, err
		}
		return VmState{}, fmt.Errorf("%w: cannot resume a stopped vm", ErrNotRunning)
	}

	client, qmpCtx, cancel, err := p.suspendClient(ctx, metadata)
	if err != nil {
		return p.failSuspendResume(metadata, err)
	}
	defer cancel()
	defer client.Close()

	status, err := client.QueryStatus(qmpCtx)
	if err != nil {
		return p.failSuspendResume(metadata, fmt.Errorf("%w: %v", ErrQmpUnavailable, err))
	}
	switch status.Status {
	case "running":
		metadata.State.PowerState = PowerRunning
		metadata.State.LastError = ""
		return metadata.State, p.save(metadata)
	case "suspended", "paused":
		if err := client.Cont(qmpCtx); err != nil {
			return p.failSuspendResume(metadata, fmt.Errorf("resume qemu: %w", err))
		}
		metadata.State.PowerState = PowerRunning
		metadata.State.LastError = ""
		return metadata.State, p.save(metadata)
	default:
		metadata.State.PowerState = powerStateFromQMP(status.Status)
		metadata.State.LastError = fmt.Sprintf("cannot resume while qemu status is %q", status.Status)
		_ = p.save(metadata)
		return VmState{}, fmt.Errorf("%w: qemu status %s", ErrNotRunning, status.Status)
	}
}

func (p *QemuProvider) failSuspendResume(metadata *vmMetadata, err error) (VmState, error) {
	metadata.State.PowerState = PowerError
	metadata.State.LastError = err.Error()
	_ = p.save(metadata)
	return VmState{}, err
}

func (p *QemuProvider) requireStopped(metadata *vmMetadata) error {
	if metadata.State.PowerState == PowerStarting {
		// A launch intent was persisted but its process identity was not.
		// Delete/snapshot must not guess that the VM is stopped.
		return ErrNotStopped
	}
	alive := metadata.State.PID > 0 && processIdentityAlive(metadata.State.PID, metadata.State.ProcessStartTicks)
	if !alive {
		// Recover a start that crashed before the PID was persisted. Delete and
		// snapshot must never treat a live QEMU discovered only in qemu.pid as
		// stopped.
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		adopted := p.adoptPidfile(ctx, metadata)
		cancel()
		if adopted {
			_ = p.save(metadata)
			alive = true
		}
	}
	if alive {
		return ErrNotStopped
	}
	// A pidfile left by a launch that crashed before its PID was persisted is
	// the last guard for delete/snapshot. Only a process whose image is still
	// QEMU may block the operation; a PID that was recycled by an unrelated
	// process is stale metadata and must not block deletion forever.
	if pid := p.readPidfile(metadata); pid > 0 && processAlive(pid) {
		image, imageErr := processImage(pid)
		if imageErr != nil {
			// The process is alive but its image cannot be read. Failing open
			// here could delete a disk a live QEMU still owns, so refuse.
			p.config.Logger.Warn("cannot identify live pidfile process; refusing stopped-only operation",
				"vm", metadata.Spec.ID, "pid", pid, "error", imageErr)
			return ErrNotStopped
		}
		if qemuImageName(image) {
			return ErrNotStopped
		}
		// A PID recycled by an unrelated process is stale metadata: it must not
		// block deletion until that process happens to exit.
		p.config.Logger.Warn("removing stale qemu pidfile",
			"vm", metadata.Spec.ID, "pid", pid, "image", image)
		p.removePidfile(metadata)
	}
	return nil
}

func (p *QemuProvider) readPidfile(metadata *vmMetadata) int {
	return readPidfileInDir(filepath.Dir(metadata.State.DiskPath))
}

func (p *QemuProvider) CreateSnapshot(ctx context.Context, vmID string, tag string) (VmState, error) {
	unlock, err := p.locks.Lock(ctx, vmID)
	if err != nil {
		return VmState{}, err
	}
	defer unlock()

	metadata, err := p.load(vmID)
	if err != nil {
		return VmState{}, err
	}
	if err := p.requireStopped(metadata); err != nil {
		return VmState{}, err
	}
	if tag == "" || strings.ContainsAny(tag, " \t\r\n") {
		return VmState{}, fmt.Errorf("%w: invalid snapshot tag", ErrInvalidSpec)
	}
	command := exec.CommandContext(ctx, p.config.ImageBinary, "snapshot", "-c", tag, metadata.State.DiskPath)
	if output, err := command.CombinedOutput(); err != nil {
		return VmState{}, fmt.Errorf("create snapshot: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return metadata.State, nil
}

func (p *QemuProvider) RestoreSnapshot(ctx context.Context, vmID string, tag string) (VmState, error) {
	unlock, err := p.locks.Lock(ctx, vmID)
	if err != nil {
		return VmState{}, err
	}
	defer unlock()

	metadata, err := p.load(vmID)
	if err != nil {
		return VmState{}, err
	}
	if err := p.requireStopped(metadata); err != nil {
		return VmState{}, err
	}
	command := exec.CommandContext(ctx, p.config.ImageBinary, "snapshot", "-a", tag, metadata.State.DiskPath)
	if output, err := command.CombinedOutput(); err != nil {
		return VmState{}, fmt.Errorf("restore snapshot: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return metadata.State, nil
}

func (p *QemuProvider) AttachConsole(ctx context.Context, vmID string) (string, error) {
	metadata, err := p.load(vmID)
	if err != nil {
		return "", err
	}
	return metadata.State.ConsoleURL, nil
}

func (p *QemuProvider) DeleteVm(ctx context.Context, vmID string) error {
	unlock, err := p.locks.Lock(ctx, vmID)
	if err != nil {
		return err
	}
	defer unlock()

	metadata, err := p.load(vmID)
	if err != nil {
		return err
	}
	if err := p.requireStopped(metadata); err != nil {
		return err
	}
	dir, err := p.vmDir(vmID)
	if err != nil {
		return err
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	if err := cleanupQemuRuntimeJunction(dir); err != nil {
		p.config.Logger.Warn("clean up QEMU runtime junction", "vm", vmID, "error", err)
	}
	return nil
}
