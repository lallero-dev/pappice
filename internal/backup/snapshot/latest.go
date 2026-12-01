// Package snapshot locates completed Pappice backups on disk.
package snapshot

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// Latest returns nil if the directory contains no snapshots.
func Latest(dir string) (fs.FileInfo, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var latest fs.DirEntry
	var latestBase string
	var latestSeq int
	for _, entry := range slices.Backward(entries) {
		name := entry.Name()
		if !entry.IsDir() || strings.HasPrefix(name, ".") || strings.HasPrefix(name, "restore-pre-") {
			continue
		}
		base, seq := splitSequence(name)
		if latest != nil && (base < latestBase || base == latestBase && seq <= latestSeq) {
			continue
		}
		path := filepath.Join(dir, name, "pappice.db")
		info, err := os.Stat(path)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("%s is not a regular file", path)
		}
		latest, latestBase, latestSeq = entry, base, seq
	}
	if latest == nil {
		return nil, nil
	}
	return latest.Info()
}

// Backups created in the same second have names like <timestamp>-2.
func splitSequence(name string) (string, int) {
	base, suffix, ok := strings.Cut(name, "-")
	if ok {
		if seq, err := strconv.Atoi(suffix); err == nil && seq > 0 {
			return base, seq
		}
	}
	return name, 0
}
