// Package health provides the minimal loopback health surface shared by the
// host-side VM supervisor and the in-guest agent.
package health

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"time"
)

type Response struct {
	Status        string `json:"status"`
	Service       string `json:"service"`
	Version       string `json:"version"`
	Now           string `json:"now"`
	InstanceNonce string `json:"instanceNonce,omitempty"`
	InstanceID    string `json:"instanceId,omitempty"`
	InstanceProof string `json:"instanceProof,omitempty"`
}

// Identity describes how a host-side service proves it belongs to this
// installation. KeyFile is a 0600 file written by the desktop shell; the key is
// never echoed or accepted from argv. Nonce is the deprecated public echo.
type Identity struct {
	Nonce   string
	ID      string
	KeyFile string
}

const challengeHeader = "X-Agent-In-Box-Challenge"

// NewHandler preserves the guest-agent API (no installation identity).
func NewHandler(service, version, instanceNonce string) http.Handler {
	return NewHandlerWithIdentity(service, version, Identity{Nonce: instanceNonce})
}

func NewHandlerWithIdentity(service, version string, identity Identity) http.Handler {
	mux := http.NewServeMux()

	write := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		response := Response{
			Status:  "ok",
			Service: service,
			Version: version,
			Now:     time.Now().UTC().Format(time.RFC3339Nano),
		}
		if identity.ID != "" {
			response.InstanceID = identity.ID
			challenge := r.Header.Get(challengeHeader)
			if validChallenge(challenge) {
				if key, err := readKey(identity.KeyFile); err == nil {
					response.InstanceProof = proof(key, service, identity.ID, challenge)
				}
			}
		} else {
			response.InstanceNonce = identity.Nonce
		}
		_ = json.NewEncoder(w).Encode(response)
	}

	mux.HandleFunc("GET /healthz", write)
	mux.HandleFunc("GET /readyz", write)

	return mux
}

func validChallenge(value string) bool {
	if len(value) < 16 || len(value) > 200 {
		return false
	}
	for _, char := range value {
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || char == '-' || char == '_' {
			continue
		}
		return false
	}
	return true
}

func readKey(file string) (string, error) {
	if file == "" {
		return "", os.ErrNotExist
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return "", err
	}
	key := strings.TrimSpace(string(data))
	if len(key) < 32 || len(key) > 128 {
		return "", os.ErrInvalid
	}
	return key, nil
}

func proof(key, service, instanceID, challenge string) string {
	mac := hmac.New(sha256.New, []byte(key))
	_, _ = mac.Write([]byte(service + "\n" + instanceID + "\n" + challenge))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}
