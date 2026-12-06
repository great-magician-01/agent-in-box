package guestagent

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const defaultMaxWorkspaceArchiveBytes int64 = 512 << 20

// archiveWorkspace streams a bounded tar.gz of one configured workspace root.
// Symlinks are rejected instead of being followed or silently dropped.
func (s *Server) archiveWorkspace(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeActionError(w, http.StatusMethodNotAllowed, "", "method_not_allowed", "method not allowed")
		return
	}
	// Each archive stages up to maxWorkspaceArchiveBytes on disk. Serialize
	// them and reject a concurrent request instead of queueing: two
	// simultaneous 512 MiB archives can fill the guest's data volume, and a
	// queued request would only add latency for a caller that will retry.
	select {
	case s.workspaceArchiveSem <- struct{}{}:
		defer func() { <-s.workspaceArchiveSem }()
	default:
		writeActionError(w, http.StatusTooManyRequests, "", "workspace_archive_busy",
			"another workspace archive is already in progress")
		return
	}
	workspace, err := s.resolveWorkspacePath(r.URL.Query().Get("path"))
	if err != nil {
		writeActionError(w, http.StatusBadRequest, "", "invalid_workspace", err.Error())
		return
	}
	info, err := os.Stat(workspace)
	if err != nil || !info.IsDir() {
		writeActionError(w, http.StatusBadRequest, "", "invalid_workspace", "workspace must be an existing directory")
		return
	}
	tempDir, err := workspaceArchiveTempDir(workspace)
	if err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not prepare archive staging directory")
		return
	}
	temp, err := os.CreateTemp(tempDir, "agent-in-box-workspace-*.tar.gz")
	if err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not create archive")
		return
	}
	defer func() {
		_ = temp.Close()
		_ = os.Remove(temp.Name())
	}()

	hash := sha256.New()
	multi := io.MultiWriter(temp, hash)
	var fileCount int
	var totalBytes int64
	bounded := &boundedWriter{writer: multi, remaining: s.maxWorkspaceArchiveBytes}
	gzipWriter := gzip.NewWriter(bounded)
	tarWriter := tar.NewWriter(gzipWriter)
	walkErr := walkWorkspace(r.Context(), workspace, func(relative string, entryInfo os.FileInfo, file *os.File) error {
		header, err := tar.FileInfoHeader(entryInfo, "")
		if err != nil {
			return err
		}
		header.Name = filepath.ToSlash(relative)
		header.Uid = 0
		header.Gid = 0
		header.Uname = ""
		header.Gname = ""
		if entryInfo.IsDir() && !strings.HasSuffix(header.Name, "/") {
			header.Name += "/"
		}
		if entryInfo.Mode().IsRegular() &&
			(entryInfo.Size() < 0 || entryInfo.Size() > s.maxWorkspaceArchiveBytes-totalBytes) {
			return errors.New("workspace exceeds the archive size limit")
		}
		if err := tarWriter.WriteHeader(header); err != nil {
			return err
		}
		if !entryInfo.Mode().IsRegular() {
			return nil
		}
		written, copyErr := copyNContext(r.Context(), tarWriter, file, entryInfo.Size())
		if copyErr != nil {
			return copyErr
		}
		if written != entryInfo.Size() {
			return fmt.Errorf("workspace file changed while archiving: %s", relative)
		}
		fileCount++
		totalBytes += written
		return nil
	})
	if walkErr != nil {
		writeActionError(w, http.StatusBadRequest, "", "workspace_archive_failed", walkErr.Error())
		return
	}
	if err := tarWriter.Close(); err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", err.Error())
		return
	}
	if err := gzipWriter.Close(); err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", err.Error())
		return
	}
	if err := temp.Sync(); err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", err.Error())
		return
	}
	stat, err := temp.Stat()
	if err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", err.Error())
		return
	}
	if stat.Size() > s.maxWorkspaceArchiveBytes {
		writeActionError(w, http.StatusBadRequest, "", "workspace_too_large",
			"workspace archive exceeds the size limit")
		return
	}
	if _, err := temp.Seek(0, io.SeekStart); err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", fmt.Sprintf("%d", stat.Size()))
	w.Header().Set("X-Agent-In-Box-Sha256", hex.EncodeToString(hash.Sum(nil)))
	w.Header().Set("X-Agent-In-Box-Files", fmt.Sprintf("%d", fileCount))
	w.Header().Set("X-Agent-In-Box-Workspace-Bytes", fmt.Sprintf("%d", totalBytes))
	http.ServeContent(w, r, "workspace.tar.gz", stat.ModTime(), temp)
}

// workspaceArchiveTempDir places archive staging on the workspace's volume.
// os.TempDir() is often the guest's system partition, which a large archive
// could fill. The directory is a sibling of the workspace (never inside it),
// so the archive walk cannot capture its own temporary file.
func workspaceArchiveTempDir(workspace string) (string, error) {
	dir := filepath.Join(filepath.Dir(workspace), ".agent-in-box-tmp")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	return dir, nil
}

type boundedWriter struct {
	writer    io.Writer
	remaining int64
}

func (w *boundedWriter) Write(data []byte) (int, error) {
	if int64(len(data)) > w.remaining {
		return 0, errors.New("workspace archive exceeds the output size limit")
	}
	w.remaining -= int64(len(data))
	return w.writer.Write(data)
}

// walkWorkspace opens every object relative to one os.Root. Even if a path is
// replaced while walking, the opened object cannot escape the workspace root.
func walkWorkspace(
	ctx context.Context,
	workspace string,
	visit func(relative string, info os.FileInfo, file *os.File) error,
) error {
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return err
	}
	defer root.Close()
	var walk func(string) error
	walk = func(directory string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		dir, err := root.Open(directory)
		if err != nil {
			return err
		}
		info, err := dir.Stat()
		if err == nil && !info.IsDir() {
			err = fmt.Errorf("workspace entry is no longer a directory: %s", directory)
		}
		if err != nil {
			_ = dir.Close()
			return err
		}
		entries, readErr := dir.ReadDir(-1)
		closeErr := dir.Close()
		if readErr != nil {
			return readErr
		}
		if closeErr != nil {
			return closeErr
		}
		for _, entry := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			relative := path.Join(filepath.ToSlash(directory), entry.Name())
			if entry.Type()&os.ModeSymlink != 0 {
				return fmt.Errorf("workspace contains a symbolic link: %s", relative)
			}
			child, err := root.Open(relative)
			if err != nil {
				return err
			}
			childInfo, err := child.Stat()
			if err != nil {
				_ = child.Close()
				return err
			}
			if !childInfo.IsDir() && !childInfo.Mode().IsRegular() {
				_ = child.Close()
				return fmt.Errorf("workspace contains an unsupported file type: %s", relative)
			}
			if childInfo.IsDir() {
				_ = child.Close()
				if err := visit(relative, childInfo, nil); err != nil {
					return err
				}
				if err := walk(relative); err != nil {
					return err
				}
				continue
			}
			visitErr := visit(relative, childInfo, child)
			closeErr := child.Close()
			if visitErr != nil {
				return visitErr
			}
			if closeErr != nil {
				return closeErr
			}
		}
		return nil
	}
	return walk(".")
}

func copyNContext(
	ctx context.Context,
	destination io.Writer,
	source io.Reader,
	size int64,
) (int64, error) {
	if size < 0 {
		return 0, errors.New("negative copy size")
	}
	buffer := make([]byte, 128*1024)
	var written int64
	for written < size {
		if err := ctx.Err(); err != nil {
			return written, err
		}
		remaining := size - written
		chunk := int64(len(buffer))
		if remaining < chunk {
			chunk = remaining
		}
		count, readErr := source.Read(buffer[:chunk])
		if count > 0 {
			output, writeErr := destination.Write(buffer[:count])
			written += int64(output)
			if writeErr != nil {
				return written, writeErr
			}
			if output != count {
				return written, io.ErrShortWrite
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return written, readErr
		}
	}
	return written, nil
}

// restoreWorkspace verifies and atomically replaces a workspace directory.
// Extraction happens in a sibling directory; symlinks and path escapes are rejected.
func (s *Server) restoreWorkspace(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		writeActionError(w, http.StatusMethodNotAllowed, "", "method_not_allowed", "method not allowed")
		return
	}
	workspace, err := s.resolveWorkspacePath(r.URL.Query().Get("path"))
	if err != nil {
		writeActionError(w, http.StatusBadRequest, "", "invalid_workspace", err.Error())
		return
	}
	expectedSha := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Agent-In-Box-Sha256")))
	if expectedSha != "" && !validSha256(expectedSha) {
		writeActionError(w, http.StatusBadRequest, "", "invalid_checksum", "invalid workspace SHA-256")
		return
	}
	upload, err := os.CreateTemp("", "agent-in-box-workspace-upload-*.tar.gz")
	if err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not stage upload")
		return
	}
	uploadPath := upload.Name()
	defer os.Remove(uploadPath)
	hash := sha256.New()
	limited := http.MaxBytesReader(w, r.Body, s.maxWorkspaceArchiveBytes)
	uploaded, err := copyNContext(
		r.Context(),
		io.MultiWriter(upload, hash),
		limited,
		s.maxWorkspaceArchiveBytes+1,
	)
	closeErr := upload.Close()
	if uploaded > s.maxWorkspaceArchiveBytes {
		err = errors.New("workspace archive exceeds the size limit")
	}
	if err != nil {
		writeActionError(w, http.StatusRequestEntityTooLarge, "", "archive_too_large", "workspace archive exceeds the size limit")
		return
	}
	if closeErr != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", closeErr.Error())
		return
	}
	actualSha := hex.EncodeToString(hash.Sum(nil))
	if expectedSha != "" && subtle.ConstantTimeCompare([]byte(expectedSha), []byte(actualSha)) != 1 {
		writeActionError(w, http.StatusBadRequest, "", "checksum_mismatch", "workspace archive SHA-256 does not match")
		return
	}

	parent := filepath.Dir(workspace)
	workspaceName := filepath.Base(workspace)
	owner, err := workspaceOwnerAt(workspace)
	if err != nil {
		writeActionError(w, http.StatusBadRequest, "", "invalid_workspace", "could not determine workspace owner")
		return
	}
	parentRoot, err := os.OpenRoot(parent)
	if err != nil {
		writeActionError(w, http.StatusBadRequest, "", "invalid_workspace", "workspace parent directory does not exist")
		return
	}
	defer parentRoot.Close()
	suffix, err := randomSuffix()
	if err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", err.Error())
		return
	}
	stagingName := "." + workspaceName + ".restore-" + suffix
	if err := parentRoot.Mkdir(stagingName, 0o700); err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not stage workspace restore")
		return
	}
	// The Root pins the directory handle. Even if the worker renames the
	// staging path and replaces it with a symlink, extraction and ownership
	// changes stay inside the directory this process created.
	stagingRoot, err := parentRoot.OpenRoot(stagingName)
	if err != nil {
		_ = parentRoot.RemoveAll(stagingName)
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not stage workspace restore")
		return
	}
	cleanupStaging := true
	defer func() {
		_ = stagingRoot.Close()
		if cleanupStaging {
			_ = parentRoot.RemoveAll(stagingName)
		}
	}()
	fileCount, extractedBytes, err := extractWorkspaceArchive(r.Context(), uploadPath, stagingRoot, s.maxWorkspaceArchiveBytes)
	if err != nil {
		writeActionError(w, http.StatusBadRequest, "", "workspace_restore_failed", err.Error())
		return
	}
	if err := applyWorkspaceOwner(stagingRoot, owner); err != nil {
		writeActionError(w, http.StatusInternalServerError, "", "workspace_restore_failed", "could not restore workspace ownership")
		return
	}

	backupName := workspaceName + ".pre-restore-" + suffix
	hadPrevious := false
	if _, statErr := parentRoot.Lstat(workspaceName); statErr == nil {
		if err := parentRoot.Rename(workspaceName, backupName); err != nil {
			writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not move existing workspace")
			return
		}
		hadPrevious = true
	}
	if err := parentRoot.Rename(stagingName, workspaceName); err != nil {
		if hadPrevious {
			_ = parentRoot.Rename(backupName, workspaceName)
		}
		writeActionError(w, http.StatusInternalServerError, "", "unavailable", "could not activate restored workspace")
		return
	}
	cleanupStaging = false
	if hadPrevious {
		_ = parentRoot.RemoveAll(backupName)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"path":      workspace,
		"fileCount": fileCount,
		"sizeBytes": extractedBytes,
		"sha256":    actualSha,
	})
}

func (s *Server) resolveWorkspacePath(raw string) (string, error) {
	if len(s.workspaceRoots) == 0 {
		return "", errors.New("workspace operations are disabled")
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("workspace path is required")
	}
	cleaned := filepath.Clean(trimmed)
	if !filepath.IsAbs(cleaned) || filepath.Dir(cleaned) == cleaned ||
		strings.ContainsRune(cleaned, 0) || pathHasParentSegment(cleaned) {
		return "", errors.New("workspace must be a cleaned absolute path without '..' or a filesystem root")
	}
	resolved := cleaned
	if _, err := os.Lstat(cleaned); err == nil {
		real, err := filepath.EvalSymlinks(cleaned)
		if err != nil {
			return "", fmt.Errorf("could not resolve workspace: %w", err)
		}
		resolved = real
	} else if os.IsNotExist(err) {
		parent, err := filepath.EvalSymlinks(filepath.Dir(cleaned))
		if err != nil {
			return "", fmt.Errorf("could not resolve workspace parent: %w", err)
		}
		resolved = filepath.Join(parent, filepath.Base(cleaned))
	} else {
		return "", fmt.Errorf("could not inspect workspace: %w", err)
	}
	for _, root := range s.workspaceRoots {
		realRoot, err := filepath.EvalSymlinks(root)
		if err != nil {
			continue
		}
		relative, err := filepath.Rel(realRoot, resolved)
		if err != nil || filepath.IsAbs(relative) || relative == "." || relative == ".." ||
			strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
			continue
		}
		return resolved, nil
	}
	return "", errors.New("workspace path is outside the configured workspace roots")
}

func extractWorkspaceArchive(ctx context.Context, archivePath string, staging *os.Root, maxBytes int64) (int, int64, error) {
	file, err := os.Open(archivePath)
	if err != nil {
		return 0, 0, err
	}
	defer file.Close()
	gzipReader, err := gzip.NewReader(file)
	if err != nil {
		return 0, 0, fmt.Errorf("invalid gzip archive: %w", err)
	}
	defer gzipReader.Close()
	reader := tar.NewReader(gzipReader)
	var fileCount int
	var entryCount int
	var totalBytes int64
	for {
		if err := ctx.Err(); err != nil {
			return 0, 0, err
		}
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return 0, 0, fmt.Errorf("invalid tar archive: %w", err)
		}
		entryCount++
		if entryCount > 100_000 {
			return 0, 0, errors.New("workspace archive contains too many entries")
		}
		cleaned := path.Clean(header.Name)
		if cleaned == "." || strings.HasPrefix(cleaned, "/") || cleaned == ".." ||
			strings.HasPrefix(cleaned, "../") || strings.ContainsRune(cleaned, 0) {
			return 0, 0, fmt.Errorf("unsafe archive entry: %s", header.Name)
		}
		relative := filepath.FromSlash(cleaned)
		switch header.Typeflag {
		case tar.TypeDir:
			if err := staging.MkdirAll(relative, 0o700); err != nil {
				return 0, 0, err
			}
		case tar.TypeReg, tar.TypeRegA:
			if header.Size < 0 || header.Size > maxBytes-totalBytes {
				return 0, 0, errors.New("restored workspace exceeds the size limit")
			}
			if err := staging.MkdirAll(filepath.Dir(relative), 0o700); err != nil {
				return 0, 0, err
			}
			out, err := staging.OpenFile(relative, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
			if err != nil {
				return 0, 0, err
			}
			copied, copyErr := copyNContext(ctx, out, reader, header.Size)
			closeErr := out.Close()
			if copyErr != nil {
				return 0, 0, copyErr
			}
			if closeErr != nil {
				return 0, 0, closeErr
			}
			if copied != header.Size {
				return 0, 0, errors.New("truncated workspace archive entry")
			}
			fileCount++
			totalBytes += copied
		default:
			return 0, 0, fmt.Errorf("unsupported archive entry type for %s", header.Name)
		}
	}
	return fileCount, totalBytes, nil
}

func pathWithin(root, candidate string) bool {
	relative, err := filepath.Rel(root, candidate)
	if err != nil {
		return false
	}
	return relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)) && !filepath.IsAbs(relative)
}

func randomSuffix() (string, error) {
	buffer := make([]byte, 6)
	if _, err := rand.Read(buffer); err != nil {
		return "", err
	}
	return hex.EncodeToString(buffer), nil
}

func validSha256(value string) bool {
	if len(value) != 64 {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}
