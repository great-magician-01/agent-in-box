//go:build !linux && !windows

package guestagent

func readMemoryStats() MemoryStats {
	return unavailableMemoryStats()
}
