//go:build windows

package guestagent

import "unsafe"

type memoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

var procGlobalMemoryStatusEx = kernel32.NewProc("GlobalMemoryStatusEx")

// readMemoryStats queries GlobalMemoryStatusEx. A failed call reports
// unavailable instead of failing the heartbeat.
func readMemoryStats() MemoryStats {
	status := memoryStatusEx{Length: uint32(unsafe.Sizeof(memoryStatusEx{}))}
	result, _, _ := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&status)))
	if result == 0 || status.TotalPhys == 0 {
		return unavailableMemoryStats()
	}
	available := status.AvailPhys
	if available > status.TotalPhys {
		available = status.TotalPhys
	}
	return MemoryStats{
		TotalBytes:     int64(status.TotalPhys),
		AvailableBytes: int64(available),
		Source:         MemorySourceGlobalMemoryStatus,
	}
}
