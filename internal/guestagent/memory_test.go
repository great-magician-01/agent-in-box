package guestagent

import "testing"

func TestParseMemInfo(t *testing.T) {
	tests := []struct {
		name    string
		content string
		want    MemoryStats
	}{
		{
			name: "normal",
			content: "MemTotal:        4096000 kB\n" +
				"MemFree:          200000 kB\n" +
				"MemAvailable:    3072000 kB\n" +
				"Buffers:           10000 kB\n",
			want: MemoryStats{
				TotalBytes:     4096000 * 1024,
				AvailableBytes: 3072000 * 1024,
				Source:         MemorySourceProcMeminfo,
			},
		},
		{
			name: "available clamps to total",
			content: "MemTotal:          100 kB\n" +
				"MemAvailable:      200 kB\n",
			want: MemoryStats{
				TotalBytes:     100 * 1024,
				AvailableBytes: 100 * 1024,
				Source:         MemorySourceProcMeminfo,
			},
		},
		{
			name: "missing available",
			content: "MemTotal:        4096000 kB\n" +
				"MemFree:          200000 kB\n",
			want: unavailableMemoryStats(),
		},
		{
			name:    "missing total",
			content: "MemAvailable:    3072000 kB\n",
			want:    unavailableMemoryStats(),
		},
		{
			name: "zero total",
			content: "MemTotal:              0 kB\n" +
				"MemAvailable:          0 kB\n",
			want: unavailableMemoryStats(),
		},
		{
			name: "malformed total value",
			content: "MemTotal:        not-a-number kB\n" +
				"MemAvailable:    3072000 kB\n",
			want: unavailableMemoryStats(),
		},
		{
			name: "malformed available value",
			content: "MemTotal:        4096000 kB\n" +
				"MemAvailable:    -12 kB\n",
			want: unavailableMemoryStats(),
		},
		{
			name: "malformed line without value",
			content: "MemTotal:\n" +
				"MemAvailable:    3072000 kB\n",
			want: unavailableMemoryStats(),
		},
		{
			name:    "empty content",
			content: "",
			want:    unavailableMemoryStats(),
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := parseMemInfo(test.content)
			if got != test.want {
				t.Fatalf("parseMemInfo() = %+v, want %+v", got, test.want)
			}
		})
	}
}

func TestReadMemoryStatsReportsKnownSource(t *testing.T) {
	stats := readMemoryStats()
	switch stats.Source {
	case MemorySourceUnavailable:
		if stats.TotalBytes != 0 || stats.AvailableBytes != 0 {
			t.Fatalf("unavailable memory must report zero values: %+v", stats)
		}
	case MemorySourceProcMeminfo, MemorySourceGlobalMemoryStatus:
		if stats.TotalBytes <= 0 {
			t.Fatalf("available memory source must report a positive total: %+v", stats)
		}
		if stats.AvailableBytes < 0 || stats.AvailableBytes > stats.TotalBytes {
			t.Fatalf("available bytes out of range: %+v", stats)
		}
	default:
		t.Fatalf("unexpected memory source: %+v", stats)
	}
}
