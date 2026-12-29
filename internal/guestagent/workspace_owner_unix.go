//go:build !windows

package guestagent

import (
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

type workspaceOwner struct {
	uid   int
	gid   int
	valid bool
}

func workspaceOwnerAt(workspace string) (workspaceOwner, error) {
	target := workspace
	info, err := os.Stat(target)
	if os.IsNotExist(err) {
		target = filepath.Dir(workspace)
		info, err = os.Stat(target)
	}
	if err != nil {
		return workspaceOwner{}, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return workspaceOwner{}, nil
	}
	return workspaceOwner{uid: int(stat.Uid), gid: int(stat.Gid), valid: true}, nil
}

func applyWorkspaceOwner(root *os.Root, owner workspaceOwner) error {
	if !owner.valid {
		return nil
	}
	// Walk the pinned root, never a path that the worker can replace. Archive
	// extraction rejects symlinks, so Chown cannot be redirected outside.
	return fs.WalkDir(root.FS(), ".", func(name string, _ fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		return root.Chown(name, owner.uid, owner.gid)
	})
}

// applyWorkspaceRootOwner transfers a directory opened as an os.Root to the
// workspace owner without resolving a pathname outside that pinned directory.
func applyWorkspaceRootOwner(root *os.Root, owner workspaceOwner) error {
	if !owner.valid {
		return nil
	}
	return root.Chown(".", owner.uid, owner.gid)
}

func chownWorkspaceEntry(root *os.Root, name string, owner workspaceOwner) error {
	if !owner.valid {
		return nil
	}
	return root.Chown(name, owner.uid, owner.gid)
}
