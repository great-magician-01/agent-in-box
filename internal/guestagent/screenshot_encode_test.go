package guestagent

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"math"
	"math/rand"
	"testing"
)

// The screenshot handler encodes with the default PNG compression level. This
// benchmark exists to decide, with numbers, whether a faster level is worth
// its larger payload: it reports encode time and encoded size per level for
// frames that resemble what the in-guest drivers capture (*image.RGBA).

func BenchmarkScreenshotEncode(b *testing.B) {
	frames := []struct {
		name  string
		image *image.RGBA
	}{
		{"flat-1080p", desktopFrame(1920, 1080, false, 1)},
		{"photo-1080p", desktopFrame(1920, 1080, true, 2)},
		{"text-1080p", textFrame(1920, 1080, 3)},
	}
	levels := []struct {
		name  string
		level png.CompressionLevel
	}{
		{"default", png.DefaultCompression},
		{"bestspeed", png.BestSpeed},
		{"bestcompression", png.BestCompression},
	}
	for _, frame := range frames {
		for _, level := range levels {
			b.Run(frame.name+"/"+level.name, func(b *testing.B) {
				encoder := &png.Encoder{CompressionLevel: level.level}
				var buffer bytes.Buffer
				b.ReportAllocs()
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					buffer.Reset()
					if err := encoder.Encode(&buffer, frame.image); err != nil {
						b.Fatal(err)
					}
				}
				b.StopTimer()
				b.ReportMetric(float64(buffer.Len()), "bytes")
			})
		}
	}
}

func TestScreenshotEncoderLevel(t *testing.T) {
	// isolate the default assertion from an operator or CI environment that
	// happens to set the screenshot PNG level variable.
	t.Setenv("AGENT_IN_BOX_SCREENSHOT_PNG_LEVEL", "")
	if got := screenshotEncoder().CompressionLevel; got != png.BestSpeed {
		t.Fatalf("default level = %v, want BestSpeed", got)
	}
	for value, want := range map[string]png.CompressionLevel{
		"default":           png.DefaultCompression,
		" BESTCOMPRESSION ": png.BestCompression,
		"none":              png.NoCompression,
		"not-a-level":       png.BestSpeed,
	} {
		t.Setenv("AGENT_IN_BOX_SCREENSHOT_PNG_LEVEL", value)
		if got := screenshotEncoder().CompressionLevel; got != want {
			t.Fatalf("level for %q = %v, want %v", value, got, want)
		}
	}
}

func fillRect(img *image.RGBA, rect image.Rectangle, c color.RGBA) {
	for y := rect.Min.Y; y < rect.Max.Y; y++ {
		for x := rect.Min.X; x < rect.Max.X; x++ {
			img.SetRGBA(x, y, c)
		}
	}
}

// glyphs paints text-like detail: 8x16 cells that are either blank or hold a
// random glyph, so the frame has the high-frequency structure of real text
// without carrying any real content.
func glyphs(img *image.RGBA, rect image.Rectangle, rng *rand.Rand, ink color.RGBA) {
	const cellW, cellH = 8, 16
	for y := rect.Min.Y; y+cellH <= rect.Max.Y; y += cellH {
		for x := rect.Min.X; x+cellW <= rect.Max.X; x += cellW {
			if rng.Intn(100) < 18 {
				continue
			}
			for dy := 3; dy < 13; dy++ {
				for dx := 1; dx < 7; dx++ {
					if rng.Intn(100) < 38 {
						img.SetRGBA(x+dx, y+dy, ink)
					}
				}
			}
		}
	}
}

// desktopFrame draws windows with flat chrome and text over a plain or a
// photographic wallpaper.
func desktopFrame(width, height int, photo bool, seed int64) *image.RGBA {
	rng := rand.New(rand.NewSource(seed))
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	if photo {
		// Spatially correlated colour, like a photo: compressible, but far
		// less than flat UI.
		for y := 0; y < height; y++ {
			for x := 0; x < width; x++ {
				red := 128 + 90*math.Sin(float64(x)/97.0) + 40*math.Sin(float64(y)/53.0)
				green := 120 + 80*math.Sin(float64(x+y)/71.0)
				blue := 140 + 70*math.Sin(float64(y)/41.0) + 30*math.Cos(float64(x)/29.0)
				jitter := float64(rng.Intn(9) - 4)
				img.SetRGBA(x, y, color.RGBA{
					R: clamp8(red + jitter),
					G: clamp8(green + jitter),
					B: clamp8(blue + jitter),
					A: 0xff,
				})
			}
		}
	} else {
		fillRect(img, img.Bounds(), color.RGBA{R: 0x2b, G: 0x33, B: 0x40, A: 0xff})
	}
	windows := []image.Rectangle{
		image.Rect(width/12, height/10, width*7/12, height*8/10),
		image.Rect(width/2, height/6, width*11/12, height*9/10),
		image.Rect(width/5, height/3, width*4/5, height*19/20),
	}
	for index, window := range windows {
		fillRect(img, image.Rect(window.Min.X-1, window.Min.Y-1, window.Max.X+1, window.Max.Y+1), color.RGBA{R: 0x10, G: 0x10, B: 0x14, A: 0xff})
		fillRect(img, window, color.RGBA{R: 0xf5, G: 0xf5, B: 0xf7, A: 0xff})
		title := image.Rect(window.Min.X, window.Min.Y, window.Max.X, window.Min.Y+28)
		fillRect(img, title, color.RGBA{R: 0x30 + uint8(index*40), G: 0x50, B: 0x90, A: 0xff})
		body := image.Rect(window.Min.X+12, window.Min.Y+40, window.Max.X-12, window.Max.Y-12)
		glyphs(img, body, rng, color.RGBA{R: 0x20, G: 0x20, B: 0x28, A: 0xff})
	}
	return img
}

// textFrame is a full-screen editor: almost all detail is text.
func textFrame(width, height int, seed int64) *image.RGBA {
	rng := rand.New(rand.NewSource(seed))
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	fillRect(img, img.Bounds(), color.RGBA{R: 0x1e, G: 0x1e, B: 0x1e, A: 0xff})
	glyphs(img, image.Rect(60, 40, width-20, height-20), rng, color.RGBA{R: 0xd4, G: 0xd4, B: 0xd4, A: 0xff})
	return img
}

func clamp8(value float64) uint8 {
	if value < 0 {
		return 0
	}
	if value > 255 {
		return 255
	}
	return uint8(value)
}
