//go:build linux

package guestagent

import "os"

const meminfoPath = "/proc/meminfo"

func readMemoryStats() MemoryStats {
	content, err := os.ReadFile(meminfoPath)
	if err != nil {
		return unavailableMemoryStats()
	}
	return parseMemInfo(string(content))
}
