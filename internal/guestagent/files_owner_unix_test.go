//go:build !windows

package guestagent

import (
	"net/http"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestFileUploadTransfersOwnershipToWorkspaceOwner(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires root to verify ownership transfer")
	}
	const uid, gid = 65534, 65534
	root := t.TempDir()
	if err := os.Chown(root, uid, gid); err != nil {
		t.Fatalf("chown workspace root: %v", err)
	}
	handler := newFileTransferServer(t, 1024, root).Handler()
	content := []byte("owned by the worker")
	digest := fileTransferSHA(content)
	target := filepath.Join(root, "tasks", "task-1", "inputs", "input.txt")
	uploaded := performFileTransferRequest(
		handler,
		http.MethodPost,
		fileTransferURL("/v1/files/upload", target, int64(len(content)), digest),
		content,
		fileTransferTestToken,
	)
	if uploaded.Code != http.StatusOK {
		t.Fatalf("upload status: %d body=%s", uploaded.Code, uploaded.Body.String())
	}
	for _, candidate := range []string{
		filepath.Join(root, "tasks"),
		filepath.Join(root, "tasks", "task-1"),
		filepath.Join(root, "tasks", "task-1", "inputs"),
		target,
	} {
		info, err := os.Stat(candidate)
		if err != nil {
			t.Fatalf("stat %s: %v", candidate, err)
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok {
			t.Fatalf("missing stat_t for %s", candidate)
		}
		if int(stat.Uid) != uid || int(stat.Gid) != gid {
			t.Fatalf("%s owner = %d:%d, want %d:%d", candidate, stat.Uid, stat.Gid, uid, gid)
		}
	}
}
