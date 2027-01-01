package guestagent

import (
	"strconv"
	"strings"
)

// Memory telemetry sources reported in Heartbeat.Memory.
const (
	MemorySourceProcMeminfo        = "proc_meminfo"
	MemorySourceGlobalMemoryStatus = "global_memory_status"
	MemorySourceUnavailable        = "unavailable"
)

func unavailableMemoryStats() MemoryStats {
	return MemoryStats{Source: MemorySourceUnavailable}
}

// collectMemoryStats is a package variable so tests can inject collection
// failures on every host platform without touching the real guest APIs.
var collectMemoryStats = readMemoryStats

// maxMeminfoKiB keeps the kB -> byte conversion from overflowing int64. Real
// guests never report more than a few terabytes.
const maxMeminfoKiB = int64(1<<62) / 1024

// parseMemInfo parses Linux /proc/meminfo content. MemTotal and MemAvailable
// are both required; anything malformed reports unavailable rather than a
// misleading partial value.
func parseMemInfo(content string) MemoryStats {
	var totalKiB, availableKiB int64
	var hasTotal, hasAvailable bool
	for _, rawLine := range strings.Split(content, "\n") {
		key, rest, ok := strings.Cut(rawLine, ":")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		if key != "MemTotal" && key != "MemAvailable" {
			continue
		}
		fields := strings.Fields(rest)
		if len(fields) == 0 {
			return unavailableMemoryStats()
		}
		value, err := strconv.ParseInt(fields[0], 10, 64)
		if err != nil || value < 0 || value > maxMeminfoKiB {
			return unavailableMemoryStats()
		}
		if key == "MemTotal" {
			totalKiB = value
			hasTotal = true
		} else {
			availableKiB = value
			hasAvailable = true
		}
	}
	if !hasTotal || !hasAvailable || totalKiB <= 0 {
		return unavailableMemoryStats()
	}
	if availableKiB > totalKiB {
		availableKiB = totalKiB
	}
	return MemoryStats{
		TotalBytes:     totalKiB * 1024,
		AvailableBytes: availableKiB * 1024,
		Source:         MemorySourceProcMeminfo,
	}
}
