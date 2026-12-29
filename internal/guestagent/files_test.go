package guestagent

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

const fileTransferTestToken = "secret-token"

func newFileTransferServer(t *testing.T, maxBytes int64, roots ...string) *Server {
	t.Helper()
	return NewServerWithOptions(ServerOptions{
		Token:                fileTransferTestToken,
		Logger:               slog.New(slog.NewTextHandler(io.Discard, nil)),
		WorkspaceRoots:       roots,
		MaxFileTransferBytes: maxBytes,
	})
}

func fileTransferSHA(content []byte) string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

func fileTransferURL(endpoint, path string, size int64, sha string) string {
	query := url.Values{}
	query.Set("path", path)
	query.Set("sizeBytes", strconv.FormatInt(size, 10))
	query.Set("sha256", sha)
	return endpoint + "?" + query.Encode()
}

func performFileTransferRequest(handler http.Handler, method, target string, body []byte, token string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, target, bytes.NewReader(body))
	request.Header.Set("Content-Type", "application/octet-stream")
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder
}

func TestFileUploadDownloadRoundTrip(t *testing.T) {
	root := t.TempDir()
	handler := newFileTransferServer(t, 1024, root).Handler()
	content := []byte{0, 1, 2, 3, 0, 'a', 'g', 'e', 'n', 't'}
	digest := fileTransferSHA(content)
	rawTarget := filepath.Join(root, "tasks") + string(filepath.Separator) + "." +
		string(filepath.Separator) + "input" + string(filepath.Separator) + "payload.bin"
	cleanedTarget := filepath.Join(root, "tasks", "input", "payload.bin")

	uploaded := performFileTransferRequest(handler, http.MethodPost,
		fileTransferURL("/v1/files/upload", rawTarget, int64(len(content)), strings.ToUpper(digest)),
		content, fileTransferTestToken)
	if uploaded.Code != http.StatusOK {
		t.Fatalf("upload status: %d body=%s", uploaded.Code, uploaded.Body.String())
	}
	response := decodeJSON[struct {
		OK        bool   `json:"ok"`
		Path      string `json:"path"`
		SizeBytes int64  `json:"sizeBytes"`
		SHA256    string `json:"sha256"`
	}](t, uploaded)
	if !response.OK || response.Path != cleanedTarget || response.SizeBytes != int64(len(content)) || response.SHA256 != digest {
		t.Fatalf("unexpected upload response: %+v", response)
	}
	// Claim retries stage the same deterministic task path again. Replacing an
	// already verified input must be atomic and must not leave staging files.
	replayed := performFileTransferRequest(handler, http.MethodPost,
		fileTransferURL("/v1/files/upload", cleanedTarget, int64(len(content)), digest),
		content, fileTransferTestToken)
	if replayed.Code != http.StatusOK {
		t.Fatalf("replayed upload status: %d body=%s", replayed.Code, replayed.Body.String())
	}

	stored, err := os.ReadFile(cleanedTarget)
	if err != nil || !bytes.Equal(stored, content) {
		t.Fatalf("stored content = %v, err=%v", stored, err)
	}
	entries, err := os.ReadDir(filepath.Dir(cleanedTarget))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "payload.bin" {
		t.Fatalf("upload left staging files behind: %+v", entries)
	}

	downloaded := performFileTransferRequest(handler, http.MethodGet,
		fileTransferURL("/v1/files/download", cleanedTarget, int64(len(content)), digest), nil, fileTransferTestToken)
	if downloaded.Code != http.StatusOK {
		t.Fatalf("download status: %d body=%s", downloaded.Code, downloaded.Body.String())
	}
	if !bytes.Equal(downloaded.Body.Bytes(), content) {
		t.Fatalf("download content = %v, want %v", downloaded.Body.Bytes(), content)
	}
	if got := downloaded.Header().Get("Content-Type"); got != "application/octet-stream" {
		t.Fatalf("download Content-Type = %q", got)
	}
	if got := downloaded.Header().Get("Content-Length"); got != strconv.Itoa(len(content)) {
		t.Fatalf("download Content-Length = %q", got)
	}
	if got := downloaded.Header().Get("X-Agent-In-Box-Sha256"); got != digest {
		t.Fatalf("download SHA header = %q", got)
	}
	if got := downloaded.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("download Cache-Control = %q", got)
	}
}

func TestFileTransferRejectsChecksumAndSizeMismatch(t *testing.T) {
	root := t.TempDir()
	handler := newFileTransferServer(t, 1024, root).Handler()
	content := []byte("verified content")
	digest := fileTransferSHA(content)

	for _, testCase := range []struct {
		name         string
		declaredSize int64
		declaredSHA  string
	}{
		{name: "upload checksum", declaredSize: int64(len(content)), declaredSHA: strings.Repeat("0", 64)},
		{name: "upload size", declaredSize: int64(len(content) + 1), declaredSHA: digest},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			target := filepath.Join(root, strings.ReplaceAll(testCase.name, " ", "-")+".bin")
			recorder := performFileTransferRequest(handler, http.MethodPost,
				fileTransferURL("/v1/files/upload", target, testCase.declaredSize, testCase.declaredSHA),
				content, fileTransferTestToken)
			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("status: %d body=%s", recorder.Code, recorder.Body.String())
			}
			if _, err := os.Stat(target); !os.IsNotExist(err) {
				t.Fatalf("mismatched upload must not create target: %v", err)
			}
			entries, err := os.ReadDir(root)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) != 0 {
				t.Fatalf("failed upload left files behind: %+v", entries)
			}
		})
	}

	target := filepath.Join(root, "download.bin")
	if err := os.WriteFile(target, content, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, testCase := range []struct {
		name         string
		declaredSize int64
		declaredSHA  string
	}{
		{name: "download checksum", declaredSize: int64(len(content)), declaredSHA: strings.Repeat("0", 64)},
		{name: "download size", declaredSize: int64(len(content) + 1), declaredSHA: digest},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			recorder := performFileTransferRequest(handler, http.MethodGet,
				fileTransferURL("/v1/files/download", target, testCase.declaredSize, testCase.declaredSHA),
				nil, fileTransferTestToken)
			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("status: %d body=%s", recorder.Code, recorder.Body.String())
			}
			if bytes.Equal(recorder.Body.Bytes(), content) {
				t.Fatal("integrity failure must not return file contents")
			}
			if got := recorder.Header().Get("Content-Type"); !strings.HasPrefix(got, "application/json") {
				t.Fatalf("error Content-Type = %q", got)
			}
		})
	}
}

func TestFileTransferEnforcesConfiguredLimit(t *testing.T) {
	root := t.TempDir()
	server := newFileTransferServer(t, 4, root)
	handler := server.Handler()
	content := []byte("12345")
	digest := fileTransferSHA(content)

	for _, testCase := range []struct {
		name         string
		declaredSize int64
	}{
		{name: "declared size", declaredSize: 5},
		{name: "actual size", declaredSize: 4},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			target := filepath.Join(root, strings.ReplaceAll(testCase.name, " ", "-")+".bin")
			recorder := performFileTransferRequest(handler, http.MethodPost,
				fileTransferURL("/v1/files/upload", target, testCase.declaredSize, digest),
				content, fileTransferTestToken)
			if recorder.Code != http.StatusRequestEntityTooLarge {
				t.Fatalf("upload status: %d body=%s", recorder.Code, recorder.Body.String())
			}
			if _, err := os.Stat(target); !os.IsNotExist(err) {
				t.Fatalf("oversized upload must not create target: %v", err)
			}
		})
	}

	target := filepath.Join(root, "large.bin")
	if err := os.WriteFile(target, content, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, declaredSize := range []int64{5, 4} {
		recorder := performFileTransferRequest(handler, http.MethodGet,
			fileTransferURL("/v1/files/download", target, declaredSize, digest), nil, fileTransferTestToken)
		if recorder.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("download declared size %d: status=%d body=%s", declaredSize, recorder.Code, recorder.Body.String())
		}
		if bytes.Equal(recorder.Body.Bytes(), content) {
			t.Fatal("oversized download must not return file contents")
		}
	}

	if got := newFileTransferServer(t, 0, root).maxFileTransferBytes; got != defaultMaxFileTransferBytes {
		t.Fatalf("zero limit default = %d, want %d", got, defaultMaxFileTransferBytes)
	}
	if got := newFileTransferServer(t, -1, root).maxFileTransferBytes; got != defaultMaxFileTransferBytes {
		t.Fatalf("negative limit default = %d, want %d", got, defaultMaxFileTransferBytes)
	}
}

func TestFileTransferRejectsUnsafePaths(t *testing.T) {
	root := t.TempDir()
	handler := newFileTransferServer(t, 1024, root).Handler()
	content := []byte("x")
	digest := fileTransferSHA(content)
	separator := string(filepath.Separator)
	paths := map[string]string{
		"outside":        filepath.Join(t.TempDir(), "outside.bin"),
		"workspace root": root,
		"parent segment": filepath.Join(root, "nested") + separator + ".." + separator + "escape.bin",
		"relative":       "relative.bin",
		"NUL":            filepath.Join(root, "bad") + string(rune(0)) + ".bin",
	}
	for name, target := range paths {
		t.Run(name, func(t *testing.T) {
			recorder := performFileTransferRequest(handler, http.MethodPost,
				fileTransferURL("/v1/files/upload", target, 1, digest), content, fileTransferTestToken)
			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("upload status: %d body=%s", recorder.Code, recorder.Body.String())
			}
			recorder = performFileTransferRequest(handler, http.MethodGet,
				fileTransferURL("/v1/files/download", target, 1, digest), nil, fileTransferTestToken)
			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("download status: %d body=%s", recorder.Code, recorder.Body.String())
			}
		})
	}

	directory := filepath.Join(root, "directory")
	if err := os.Mkdir(directory, 0o700); err != nil {
		t.Fatal(err)
	}
	recorder := performFileTransferRequest(handler, http.MethodPost,
		fileTransferURL("/v1/files/upload", directory, 1, digest), content, fileTransferTestToken)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("directory upload status: %d body=%s", recorder.Code, recorder.Body.String())
	}
	recorder = performFileTransferRequest(handler, http.MethodGet,
		fileTransferURL("/v1/files/download", directory, 1, digest), nil, fileTransferTestToken)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("directory download status: %d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestFileTransferRejectsSymlinkEscape(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	secret := filepath.Join(outside, "secret.txt")
	secretContent := []byte("outside secret")
	if err := os.WriteFile(secret, secretContent, 0o600); err != nil {
		t.Fatal(err)
	}
	linkedDirectory := filepath.Join(root, "linked")
	if err := os.Symlink(outside, linkedDirectory); err != nil {
		t.Skipf("symbolic links are unavailable on this platform: %v", err)
	}
	handler := newFileTransferServer(t, 1024, root).Handler()
	content := []byte("escaped upload")
	digest := fileTransferSHA(content)

	// The final target and its immediate parent do not exist. The existing
	// symlink higher in the parent chain must still be rejected.
	uploadTarget := filepath.Join(linkedDirectory, "missing", "escape.bin")
	recorder := performFileTransferRequest(handler, http.MethodPost,
		fileTransferURL("/v1/files/upload", uploadTarget, int64(len(content)), digest), content, fileTransferTestToken)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("symlink-parent upload status: %d body=%s", recorder.Code, recorder.Body.String())
	}
	if _, err := os.Stat(filepath.Join(outside, "missing")); !os.IsNotExist(err) {
		t.Fatalf("symlink upload escaped the workspace: %v", err)
	}
	recorder = performFileTransferRequest(handler, http.MethodGet,
		fileTransferURL("/v1/files/download", filepath.Join(linkedDirectory, "secret.txt"), int64(len(secretContent)), fileTransferSHA(secretContent)),
		nil, fileTransferTestToken)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("symlink-parent download status: %d body=%s", recorder.Code, recorder.Body.String())
	}

	linkedFile := filepath.Join(root, "file-link")
	if err := os.Symlink(secret, linkedFile); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{http.MethodPost, http.MethodGet} {
		body := content
		if method == http.MethodGet {
			body = nil
		}
		recorder = performFileTransferRequest(handler, method,
			fileTransferURL("/v1/files/"+map[string]string{http.MethodPost: "upload", http.MethodGet: "download"}[method], linkedFile, int64(len(content)), digest),
			body, fileTransferTestToken)
		if recorder.Code != http.StatusBadRequest {
			t.Fatalf("symlink file %s status: %d body=%s", method, recorder.Code, recorder.Body.String())
		}
	}
	stored, err := os.ReadFile(secret)
	if err != nil || !bytes.Equal(stored, secretContent) {
		t.Fatalf("outside file changed: %q err=%v", stored, err)
	}
}

func TestFileTransfersDisabledWithoutWorkspaceRoots(t *testing.T) {
	target := filepath.Join(t.TempDir(), "empty.bin")
	digest := fileTransferSHA(nil)
	handler := newFileTransferServer(t, 1024).Handler()
	for _, method := range []string{http.MethodPost, http.MethodGet} {
		endpoint := "/v1/files/download"
		if method == http.MethodPost {
			endpoint = "/v1/files/upload"
		}
		recorder := performFileTransferRequest(handler, method,
			fileTransferURL(endpoint, target, 0, digest), nil, fileTransferTestToken)
		if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), `"files_disabled"`) {
			t.Fatalf("disabled %s status: %d body=%s", method, recorder.Code, recorder.Body.String())
		}
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("disabled transfer must not create a file: %v", err)
	}
}

func TestFileTransfersRequireAuthentication(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "payload.bin")
	content := []byte("authenticated")
	handler := newFileTransferServer(t, 1024, root).Handler()
	for _, testCase := range []struct {
		method   string
		endpoint string
		token    string
	}{
		{method: http.MethodPost, endpoint: "/v1/files/upload"},
		{method: http.MethodGet, endpoint: "/v1/files/download"},
		{method: http.MethodPost, endpoint: "/v1/files/upload", token: "wrong"},
	} {
		recorder := performFileTransferRequest(handler, testCase.method,
			fileTransferURL(testCase.endpoint, target, int64(len(content)), fileTransferSHA(content)), content, testCase.token)
		if recorder.Code != http.StatusUnauthorized {
			t.Fatalf("%s token=%q status: %d body=%s", testCase.method, testCase.token, recorder.Code, recorder.Body.String())
		}
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("unauthenticated upload must not create a file: %v", err)
	}
}

func TestFileDownloadNotFound(t *testing.T) {
	root := t.TempDir()
	handler := newFileTransferServer(t, 1024, root).Handler()
	target := filepath.Join(root, "missing", "file.bin")
	recorder := performFileTransferRequest(handler, http.MethodGet,
		fileTransferURL("/v1/files/download", target, 0, fileTransferSHA(nil)), nil, fileTransferTestToken)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("missing download status: %d body=%s", recorder.Code, recorder.Body.String())
	}
}
