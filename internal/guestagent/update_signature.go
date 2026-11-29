package guestagent

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"os"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const guestUpdateDomain = "agent-in-box/guest-agent-update/v1"

// loadUpdatePublicKey reads a PEM or base64 DER Ed25519 public key. Missing or
// unreadable configuration leaves updates disabled (fail closed).
func loadUpdatePublicKey(file string) ed25519.PublicKey {
	file = strings.TrimSpace(file)
	if file == "" {
		file = strings.TrimSpace(os.Getenv("AGENT_IN_BOX_UPDATE_PUBLIC_KEY_FILE"))
	}
	if file == "" {
		return nil
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	key, err := parseUpdatePublicKey(string(data))
	if err != nil {
		return nil
	}
	return key
}

func parseUpdatePublicKey(value string) (ed25519.PublicKey, error) {
	trimmed := strings.TrimSpace(value)
	if block, _ := pem.Decode([]byte(trimmed)); block != nil {
		trimmed = string(block.Bytes)
		parsed, err := x509.ParsePKIXPublicKey([]byte(trimmed))
		if err != nil {
			return nil, err
		}
		key, ok := parsed.(ed25519.PublicKey)
		if !ok {
			return nil, errors.New("update public key is not Ed25519")
		}
		return key, nil
	}
	der, err := base64.StdEncoding.DecodeString(trimmed)
	if err != nil {
		return nil, err
	}
	parsed, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, err
	}
	key, ok := parsed.(ed25519.PublicKey)
	if !ok {
		return nil, errors.New("update public key is not Ed25519")
	}
	return key, nil
}

// verifyUpdateSignature checks the purpose-scoped signature over the manifest
// fields that determine what bytes will be fetched and staged.
func verifyUpdateSignature(key ed25519.PublicKey, manifest UpdateManifest) bool {
	if len(key) != ed25519.PublicKeySize || manifest.Signature == "" {
		return false
	}
	signature, err := base64.StdEncoding.DecodeString(manifest.Signature)
	if err != nil {
		return false
	}
	return ed25519.Verify(key, canonicalUpdatePayload(manifest), signature)
}

// canonicalUpdatePayload mirrors apps/desktop/src/signature.ts canonicalJson:
// object keys sorted recursively, compact separators, and JSON string escaping
// that does not escape HTML characters or U+2028/U+2029.
func canonicalUpdatePayload(manifest UpdateManifest) []byte {
	fields := map[string]string{
		"architecture": manifest.Architecture,
		"os":           manifest.OS,
		"sha256":       strings.ToLower(manifest.SHA256),
		"url":          manifest.URL,
		"version":      manifest.Version,
	}
	if manifest.ProtocolVersion != "" {
		fields["protocolVersion"] = manifest.ProtocolVersion
	}
	keys := make([]string, 0, len(fields)+1)
	for key, value := range fields {
		if value != "" {
			keys = append(keys, key)
		}
	}
	keys = append(keys, "sizeBytes")
	sort.Strings(keys)
	var builder strings.Builder
	builder.WriteString(guestUpdateDomain)
	builder.WriteByte('\n')
	builder.WriteByte('{')
	for index, key := range keys {
		if index > 0 {
			builder.WriteByte(',')
		}
		writeJSONString(&builder, key)
		builder.WriteByte(':')
		if key == "sizeBytes" {
			builder.WriteString(strconv.FormatInt(manifest.SizeBytes, 10))
		} else {
			writeJSONString(&builder, fields[key])
		}
	}
	builder.WriteByte('}')
	return []byte(builder.String())
}

func writeJSONString(builder *strings.Builder, value string) {
	builder.WriteByte('"')
	for len(value) > 0 {
		r, size := utf8.DecodeRuneInString(value)
		value = value[size:]
		switch r {
		case '"':
			builder.WriteString(`\"`)
		case '\\':
			builder.WriteString(`\\`)
		case '\b':
			builder.WriteString(`\b`)
		case '\f':
			builder.WriteString(`\f`)
		case '\n':
			builder.WriteString(`\n`)
		case '\r':
			builder.WriteString(`\r`)
		case '\t':
			builder.WriteString(`\t`)
		default:
			if r < 0x20 {
				builder.WriteString(`\u00`)
				const hex = "0123456789abcdef"
				builder.WriteByte(hex[byte(r)>>4])
				builder.WriteByte(hex[byte(r)&0x0f])
				continue
			}
			builder.WriteRune(r)
		}
	}
	builder.WriteByte('"')
}

// updateSignatureError returns the response for a missing/invalid signature.
func updateSignatureError(manifest UpdateManifest, key ed25519.PublicKey) *updateValidationError {
	if len(key) == 0 {
		return &updateValidationError{
			code:    "updates_unavailable",
			message: "signed guest updates are not configured on this agent",
		}
	}
	if manifest.Signature == "" {
		return &updateValidationError{
			code:    "signature_required",
			message: "guest update manifest must carry an Ed25519 signature",
		}
	}
	if !verifyUpdateSignature(key, manifest) {
		return &updateValidationError{
			code:    "invalid_signature",
			message: "guest update manifest signature is invalid",
		}
	}
	return nil
}
