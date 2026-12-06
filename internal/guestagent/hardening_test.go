package guestagent

import (
	"context"
	"errors"
	"image"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type deadlineProbeDesktop struct {
	screenshotTimeout time.Duration
	infoTimeout       time.Duration
}

func (d *deadlineProbeDesktop) Info(ctx context.Context) (DesktopInfo, error) {
	deadline, ok := ctx.Deadline()
	if !ok {
		return DesktopInfo{}, errors.New("desktop info context has no deadline")
	}
	d.infoTimeout = time.Until(deadline)
	return DesktopInfo{DisplayServer: "test", Width: 2, Height: 2, SessionState: "interactive"}, nil
}

func (d *deadlineProbeDesktop) Screenshot(ctx context.Context) (image.Image, error) {
	deadline, ok := ctx.Deadline()
	if !ok {
		return nil, errors.New("screenshot context has no deadline")
	}
	d.screenshotTimeout = time.Until(deadline)
	return image.NewRGBA(image.Rect(0, 0, 2, 2)), nil
}

func (d *deadlineProbeDesktop) Input(context.Context, InputRequest) error { return nil }
func (d *deadlineProbeDesktop) Close() error                              { return nil }

func newHardeningServer(desktop Desktop, roots ...string) *Server {
	return NewServerWithOptions(ServerOptions{
		Token:          "secret-token",
		Desktop:        desktop,
		Logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
		WorkspaceRoots: roots,
	})
}

func TestDesktopEndpointsApplyTimeout(t *testing.T) {
	desktop := &deadlineProbeDesktop{}
	handler := newHardeningServer(desktop).Handler()

	info := performRequest(t, handler, http.MethodGet, "/v1/desktop", "", "secret-token", "")
	if info.Code != http.StatusOK {
		t.Fatalf("desktop info status: %d body=%s", info.Code, info.Body.String())
	}
	capture := performRequest(t, handler, http.MethodGet, "/v1/screenshot", "", "secret-token", "")
	if capture.Code != http.StatusOK {
		t.Fatalf("screenshot status: %d body=%s", capture.Code, capture.Body.String())
	}
	// Without the endpoint-level context.WithTimeout both calls would receive
	// the request context, which has no deadline under httptest.
	for name, remaining := range map[string]time.Duration{
		"desktop info": desktop.infoTimeout,
		"screenshot":   desktop.screenshotTimeout,
	} {
		if remaining <= 0 || remaining > desktopCallTimeout {
			t.Fatalf("%s deadline remaining = %v, want (0, %v]", name, remaining, desktopCallTimeout)
		}
	}
}

func TestWorkspaceArchiveRejectsConcurrentArchive(t *testing.T) {
	root := t.TempDir()
	workspace := filepath.Join(root, "workspace")
	if err := os.MkdirAll(workspace, 0o700); err != nil {
		t.Fatal(err)
	}
	server := newHardeningServer(nil, root)
	server.workspaceArchiveSem <- struct{}{}
	defer func() { <-server.workspaceArchiveSem }()

	recorder := performRequest(t, server.Handler(), http.MethodGet,
		"/v1/workspace/archive?path="+workspace, "", "secret-token", "")
	if recorder.Code != http.StatusTooManyRequests {
		t.Fatalf("concurrent archive status: %d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestWorkspaceArchiveTempDirIsSiblingOfWorkspace(t *testing.T) {
	root := t.TempDir()
	workspace := filepath.Join(root, "workspace")
	if err := os.MkdirAll(workspace, 0o700); err != nil {
		t.Fatal(err)
	}
	dir, err := workspaceArchiveTempDir(workspace)
	if err != nil {
		t.Fatal(err)
	}
	if dir != filepath.Join(root, ".agent-in-box-tmp") {
		t.Fatalf("archive staging dir = %q", dir)
	}
	if pathWithin(workspace, dir) {
		t.Fatal("archive staging directory must not live inside the archived workspace")
	}
}
