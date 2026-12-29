package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"agent-in-box/internal/guestagent"
	"agent-in-box/internal/health"
)

// version is the explicit build version reported by /v1/capabilities,
// /v1/version and /v1/heartbeat. Release builds override it with:
//
//	go build -ldflags "-X main.version=<version>"
var version = "0.1.0"

func defaultGuestRoots() string {
	roots := make([]string, 0, 2)
	if runtime.GOOS == "windows" {
		if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
			roots = append(roots, home)
		}
		if temp := strings.TrimSpace(os.TempDir()); temp != "" {
			roots = append(roots, temp)
		}
	} else {
		roots = append(roots, "/home/aib-worker", "/var/lib/agent-in-box/workspaces")
	}
	return strings.Join(roots, string(os.PathListSeparator))
}

func defaultVerifyRoots() string {
	if value := strings.TrimSpace(os.Getenv("AGENT_IN_BOX_VERIFY_ROOTS")); value != "" {
		return value
	}
	return defaultGuestRoots()
}

// splitVerifyRoots uses the host path-list separator: ':' on Linux and ';' on
// Windows. Splitting Windows paths on ':' would cut off the drive letter.
func splitVerifyRoots(value string) []string {
	parts := filepath.SplitList(value)
	roots := make([]string, 0, len(parts))
	for _, part := range parts {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			roots = append(roots, trimmed)
		}
	}
	return roots
}

func splitCommaList(value string) []string {
	parts := strings.Split(value, ",")
	items := make([]string, 0, len(parts))
	for _, part := range parts {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			items = append(items, trimmed)
		}
	}
	return items
}

func defaultWorkspaceRoots() string {
	if value := strings.TrimSpace(os.Getenv("AGENT_IN_BOX_WORKSPACE_ROOTS")); value != "" {
		return value
	}
	return defaultGuestRoots()
}

func defaultUpdateDir() string {
	if configDir, err := os.UserConfigDir(); err == nil && strings.TrimSpace(configDir) != "" {
		return filepath.Join(configDir, "agent-in-box", "guest-agent", "updates")
	}
	return filepath.Join(os.TempDir(), "agent-in-box-guest-agent-updates")
}

func main() {
	addr := flag.String("addr", "127.0.0.1:7611", "guest agent listen address")
	tokenFile := flag.String("token-file", "", "0600 file containing the host-issued guest RPC bearer token")
	display := flag.String("display", os.Getenv("DISPLAY"), "X11 display, for example :0")
	actionTimeout := flag.Duration("action-timeout", 30*time.Second, "maximum time allowed for one input action (capped at 30s)")
	updateDir := flag.String("update-dir", defaultUpdateDir(), "directory for verified staged updates; empty disables update staging")
	updatePublicKeyFile := flag.String("update-public-key-file", os.Getenv("AGENT_IN_BOX_UPDATE_PUBLIC_KEY_FILE"), "Ed25519 public key (PEM or base64 DER) required to stage signed updates")
	maxUpdateBytes := flag.Int64("update-max-bytes", 128<<20, "largest guest-agent update that may be staged")
	verifyRoots := flag.String("verify-roots", defaultVerifyRoots(), "path-list-separated absolute guest roots allowed for read-only completion file evidence (';' on Windows, ':' on Linux)")
	workspaceRoots := flag.String("workspace-roots", defaultWorkspaceRoots(), "path-list-separated absolute guest roots allowed for project workspace archive and restore")
	maxWorkspaceArchiveBytes := flag.Int64("workspace-max-bytes", 512<<20, "largest workspace archive accepted or produced (capped at 512 MiB)")
	maxFileTransferBytes := flag.Int64("file-transfer-max-bytes", 256<<20, "largest single task attachment upload or artifact download in bytes (default 256 MiB)")
	allowedClientCIDRs := flag.String("allowed-client-cidrs", "10.0.2.2/32", "comma-separated client CIDRs allowed to call the authenticated API; empty is rejected")
	flag.Parse()

	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))

	desktop, err := guestagent.NewDesktop(*display)
	if err != nil {
		logger.Warn("guest desktop is unavailable; screenshot and input stay disabled", "error", err)
		desktop = nil
	}
	if desktop != nil {
		defer desktop.Close()
	}

	healthHandler := health.NewHandler("guest-agent", version, "")
	clientCIDRs := splitCommaList(*allowedClientCIDRs)
	rpc := guestagent.NewServerWithOptions(guestagent.ServerOptions{
		Token:                    "",
		TokenFile:                *tokenFile,
		AgentVersion:             version,
		Desktop:                  desktop,
		Logger:                   logger,
		ActionTimeout:            *actionTimeout,
		UpdateDir:                *updateDir,
		UpdatePublicKeyFile:      *updatePublicKeyFile,
		MaxUpdateBytes:           *maxUpdateBytes,
		VerifyRoots:              splitVerifyRoots(*verifyRoots),
		WorkspaceRoots:           splitVerifyRoots(*workspaceRoots),
		MaxWorkspaceArchiveBytes: *maxWorkspaceArchiveBytes,
		MaxFileTransferBytes:     *maxFileTransferBytes,
		AllowedClientCIDRs:       clientCIDRs,
	})
	if len(clientCIDRs) == 0 {
		logger.Error("invalid guest-agent security configuration", "error", "at least one allowed client CIDR is required")
		os.Exit(1)
	}
	if err := rpc.Validate(); err != nil {
		logger.Error("invalid guest-agent security configuration", "error", err)
		os.Exit(1)
	}
	mux := http.NewServeMux()
	mux.Handle("/healthz", healthHandler)
	mux.Handle("/readyz", healthHandler)
	mux.Handle("/v1/", rpc.Handler())

	server := &http.Server{
		Addr:              *addr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Minute,
		WriteTimeout:      15 * time.Minute,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    32 * 1024,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	errCh := make(chan error, 1)
	go func() {
		logger.Info("guest-agent listening", "addr", *addr, "version", version)
		errCh <- server.ListenAndServe()
	}()

	select {
	case <-ctx.Done():
	case err := <-errCh:
		if !errors.Is(err, http.ErrServerClosed) {
			logger.Error("guest-agent stopped unexpectedly", "error", err)
			os.Exit(1)
		}
		return
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		logger.Error("guest-agent shutdown failed", "error", err)
		os.Exit(1)
	}
	logger.Info("guest-agent stopped")
}
