//go:build windows

package guestagent

import "os"

type workspaceOwner struct {
	valid bool
}

func workspaceOwnerAt(string) (workspaceOwner, error) {
	return workspaceOwner{}, nil
}

func applyWorkspaceOwner(*os.Root, workspaceOwner) error {
	// Windows ownership is inherited through the controlled parent-directory ACL.
	return nil
}
