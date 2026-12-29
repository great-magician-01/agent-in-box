package guestagent

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const defaultMaxFileTransferBytes int64 = 256 << 20

var (
	errFileTransfersDisabled = errors.New("file transfers are disabled")
	errUnsafeFileTransfer    = errors.New("unsafe file transfer path")
)

type fileTransferTarget struct {
	cleaned  string
	root     string
	relative string
}

type fileTransferRequest struct {
	target    fileTransferTarget
	sizeBytes int64
	sha256    string
}

func (s *Server) parseFileTransferRequest(w http.ResponseWriter, r *http.Request) (fileTransferRequest, bool) {
	var request fileTransferRequest
	query := r.URL.Query()
	expectedSHA := query.Get("sha256")
	if !validSha256(expectedSHA) {
		writeActionError(w, http.StatusBadRequest, "", "invalid_checksum", "sha256 must be exactly 64 hexadecimal characters")
		return request, false
	}
	declaredSize, err := strconv.ParseInt(query.Get("sizeBytes"), 10, 64)
	if err != nil || declaredSize < 0 {
		writeActionError(w, http.StatusBadRequest, "", "invalid_size", "sizeBytes must be a non-negative integer")
		return request, false
	}
	if declaredSize > s.maxFileTransferBytes {
		writeActionError(w, http.StatusRequestEntityTooLarge, "", "file_too_large", "declared file size exceeds the transfer limit")
		return request, false
	}
	target, err := s.resolveFileTransferPath(query.Get("path"))
	if err != nil {
		if errors.Is(err, errFileTransfersDisabled) {
			writeActionError(w, http.StatusBadRequest, "", "files_disabled", err.Error())
		} else {
			writeActionError(w, http.StatusBadRequest, "", "invalid_path", err.Error())
		}
		return request, false
	}
	request.target = target
	request.sizeBytes = declaredSize
	request.sha256 = strings.ToLower(expectedSHA)
	return request, true
}

func (s *Server) resolveFileTransferPath(raw string) (fileTransferTarget, error) {
	if len(s.workspaceRoots) == 0 {
		return fileTransferTarget{}, errFileTransfersDisabled
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fileTransferTarget{}, errors.New("file path is required")
	}
	if strings.ContainsRune(trimmed, 0) || pathHasParentSegment(trimmed) {
		return fileTransferTarget{}, errors.New("file path must not contain NUL or '..' path segments")
	}
	cleaned := filepath.Clean(trimmed)
	if !filepath.IsAbs(cleaned) || filepath.Dir(cleaned) == cleaned {
		return fileTransferTarget{}, errors.New("file path must be absolute and cannot be a filesystem root")
	}
	for _, root := range s.workspaceRoots {
		relative, err := filepath.Rel(root, cleaned)
		if err != nil || relative == "." || relative == ".." || filepath.IsAbs(relative) ||
			strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
			continue
		}
		return fileTransferTarget{cleaned: cleaned, root: root, relative: relative}, nil
	}
	return fileTransferTarget{}, errors.New("file path must be inside, but not equal to, a configured workspace root")
}

// openFileTransferParent pins every directory in the parent chain. Lstat plus
// SameFile rejects symlink components and detects replacement between checking
// and opening; os.Root also prevents a racing symlink from escaping the root.
func openFileTransferParent(root *os.Root, directory string, create bool, owner workspaceOwner) (*os.Root, error) {
	current, err := root.OpenRoot(".")
	if err != nil {
		return nil, err
	}
	if directory == "." {
		return current, nil
	}
	for _, component := range strings.Split(directory, string(filepath.Separator)) {
		if component == "" || component == "." || component == ".." {
			_ = current.Close()
			return nil, errUnsafeFileTransfer
		}
		info, err := current.Lstat(component)
		created := false
		if create && errors.Is(err, os.ErrNotExist) {
			if mkdirErr := current.Mkdir(component, 0o700); mkdirErr != nil && !errors.Is(mkdirErr, os.ErrExist) {
				_ = current.Close()
				return nil, mkdirErr
			}
			created = true
			info, err = current.Lstat(component)
		}
		if err != nil {
			_ = current.Close()
			return nil, err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			_ = current.Close()
			return nil, errUnsafeFileTransfer
		}
		next, err := current.OpenRoot(component)
		if err != nil {
			_ = current.Close()
			return nil, err
		}
		openedInfo, err := next.Stat(".")
		if err != nil {
			_ = next.Close()
			_ = current.Close()
			return nil, err
		}
		if !openedInfo.IsDir() || !os.SameFile(info, openedInfo) {
			_ = next.Close()
			_ = current.Close()
			return nil, errUnsafeFileTransfer
		}
		if created {
			if err := applyWorkspaceRootOwner(next, owner); err != nil {
				_ = next.Close()
				_ = current.Close()
				return nil, err
			}
		}
		_ = current.Close()
		current = next
	}
	return current, nil
}

func createFileTransferTemp(parent *os.Root, owner workspaceOwner) (*os.File, string, error) {
	for attempt := 0; attempt < 100; attempt++ {
		suffix, err := randomSuffix()
		if err != nil {
			return nil, "", err
		}
		name := ".agent-in-box-upload-" + suffix
		file, err := parent.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return nil, "", err
		}
		if err := chownWorkspaceEntry(parent, name, owner); err != nil {
			_ = file.Close()
			_ = parent.Remove(name)
			return nil, "", err
		}
		return file, name, nil
	}
	return nil, "", errors.New("could not allocate a unique upload staging file")
}

func writeFileTransferParentError(w http.ResponseWriter, err error, download bool) {
	switch {
	case errors.Is(err, errUnsafeFileTransfer):
		writeActionError(w, http.StatusBadRequest, "", "invalid_path", "file path contains a symbolic link or non-directory parent")
	case download && errors.Is(err, os.ErrNotExist):
		writeActionError(w, http.StatusNotFound, "", "file_not_found", "file does not exist")
	default:
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not open the file parent directory")
	}
}

func (s *Server) uploadFile(w http.ResponseWriter, r *http.Request) {
	request, ok := s.parseFileTransferRequest(w, r)
	if !ok {
		return
	}
	root, err := os.OpenRoot(request.target.root)
	if err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not open the configured workspace root")
		return
	}
	defer root.Close()
	owner, err := workspaceOwnerAt(request.target.root)
	if err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not inspect the workspace owner")
		return
	}
	parent, err := openFileTransferParent(root, filepath.Dir(request.target.relative), true, owner)
	if err != nil {
		writeFileTransferParentError(w, err, false)
		return
	}
	defer parent.Close()

	name := filepath.Base(request.target.relative)
	if info, statErr := parent.Lstat(name); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			writeActionError(w, http.StatusBadRequest, "", "invalid_file_type", "upload target must be a regular, non-symlink file")
			return
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not inspect the upload target")
		return
	}

	temp, tempName, err := createFileTransferTemp(parent, owner)
	if err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not stage upload")
		return
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = temp.Close()
			_ = parent.Remove(tempName)
		}
	}()

	copyLimit := s.maxFileTransferBytes
	if copyLimit < math.MaxInt64 {
		copyLimit++
	}
	limited := http.MaxBytesReader(w, r.Body, copyLimit)
	hash := sha256.New()
	written, copyErr := copyNContext(r.Context(), io.MultiWriter(temp, hash), limited, copyLimit)
	if copyErr != nil {
		var maxBytesError *http.MaxBytesError
		if errors.As(copyErr, &maxBytesError) || written > s.maxFileTransferBytes {
			writeActionError(w, http.StatusRequestEntityTooLarge, "", "file_too_large", "uploaded file exceeds the transfer limit")
		} else {
			writeActionError(w, http.StatusBadRequest, "", "upload_failed", "could not read the complete upload body")
		}
		return
	}
	if written > s.maxFileTransferBytes {
		writeActionError(w, http.StatusRequestEntityTooLarge, "", "file_too_large", "uploaded file exceeds the transfer limit")
		return
	}
	if written != request.sizeBytes {
		writeActionError(w, http.StatusBadRequest, "", "size_mismatch", "uploaded file size does not match sizeBytes")
		return
	}
	actualSHA := hex.EncodeToString(hash.Sum(nil))
	if actualSHA != request.sha256 {
		writeActionError(w, http.StatusBadRequest, "", "sha256_mismatch", "uploaded file SHA-256 does not match sha256")
		return
	}
	if err := temp.Close(); err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not finish the staged upload")
		return
	}
	if err := parent.Rename(tempName, name); err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not activate the uploaded file")
		return
	}
	cleanup = false
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"path":      request.target.cleaned,
		"sizeBytes": written,
		"sha256":    actualSHA,
	})
}

func (s *Server) downloadFile(w http.ResponseWriter, r *http.Request) {
	request, ok := s.parseFileTransferRequest(w, r)
	if !ok {
		return
	}
	root, err := os.OpenRoot(request.target.root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeActionError(w, http.StatusNotFound, "", "file_not_found", "file does not exist")
		} else {
			writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not open the configured workspace root")
		}
		return
	}
	defer root.Close()
	parent, err := openFileTransferParent(root, filepath.Dir(request.target.relative), false, workspaceOwner{})
	if err != nil {
		writeFileTransferParentError(w, err, true)
		return
	}
	defer parent.Close()

	name := filepath.Base(request.target.relative)
	pathInfo, err := parent.Lstat(name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeActionError(w, http.StatusNotFound, "", "file_not_found", "file does not exist")
		} else {
			writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not inspect the download target")
		}
		return
	}
	if pathInfo.Mode()&os.ModeSymlink != 0 || !pathInfo.Mode().IsRegular() {
		writeActionError(w, http.StatusBadRequest, "", "invalid_file_type", "download target must be a regular, non-symlink file")
		return
	}
	file, err := parent.Open(name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeActionError(w, http.StatusNotFound, "", "file_not_found", "file does not exist")
		} else {
			writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not open the download target")
		}
		return
	}
	defer file.Close()
	openedInfo, err := file.Stat()
	if err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not inspect the opened file")
		return
	}
	if !openedInfo.Mode().IsRegular() {
		writeActionError(w, http.StatusBadRequest, "", "invalid_file_type", "download target must be a regular file")
		return
	}
	if !os.SameFile(pathInfo, openedInfo) {
		writeActionError(w, http.StatusConflict, "", "file_changed", "file changed while it was being opened")
		return
	}
	actualSize := openedInfo.Size()
	if actualSize < 0 {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "opened file reported an invalid size")
		return
	}
	if actualSize > s.maxFileTransferBytes {
		writeActionError(w, http.StatusRequestEntityTooLarge, "", "file_too_large", "downloaded file exceeds the transfer limit")
		return
	}
	if actualSize != request.sizeBytes {
		writeActionError(w, http.StatusBadRequest, "", "size_mismatch", "file size does not match sizeBytes")
		return
	}
	actualSHA, err := hashRegularFile(r.Context(), file, actualSize)
	if err != nil {
		writeActionError(w, http.StatusConflict, "", "file_changed", "file could not be read consistently")
		return
	}
	verifiedInfo, err := file.Stat()
	if err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not revalidate the opened file")
		return
	}
	if !verifiedInfo.Mode().IsRegular() || !os.SameFile(openedInfo, verifiedInfo) ||
		verifiedInfo.Size() != actualSize || !verifiedInfo.ModTime().Equal(openedInfo.ModTime()) {
		writeActionError(w, http.StatusConflict, "", "file_changed", "file changed while its checksum was being verified")
		return
	}
	if actualSHA != request.sha256 {
		writeActionError(w, http.StatusBadRequest, "", "sha256_mismatch", "file SHA-256 does not match sha256")
		return
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not rewind the verified file")
		return
	}

	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(actualSize, 10))
	w.Header().Set("X-Agent-In-Box-Sha256", actualSHA)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if _, err := copyNContext(r.Context(), w, file, actualSize); err != nil {
		s.logger.Warn("guest file download interrupted", "error", err)
	}
}
