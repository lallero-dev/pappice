package server

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"pappice/internal/backup/snapshot"
	"pappice/internal/store"
)

func (s *Server) handleAdminMaintenance(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requireAdmin(w, r); !ok {
		return
	}
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	emailStats, err := s.store.EmailNotificationStats()
	if err != nil {
		respondStoreError(w, err)
		return
	}
	databaseSize, err := s.store.DatabaseSizeBytes()
	if err != nil {
		respondStoreError(w, err)
		return
	}
	attachmentSize, err := directorySize(s.options.UploadDir)
	if err != nil {
		respondStoreError(w, err)
		return
	}
	respondJSON(w, http.StatusOK, map[string]any{
		"version":                        s.options.Version,
		"started_at":                     s.started,
		"database_path":                  s.store.Path(),
		"database_size_bytes":            databaseSize,
		"upload_path":                    s.options.UploadDir,
		"attachment_storage_bytes":       attachmentSize,
		"domain_event_retention_seconds": int(s.options.DomainEventRetention.Seconds()),
		"backup":                         backupStatus(s.options.BackupDir),
		"uploads":                        s.publicUploadConfig(),
		"email": map[string]any{
			"enabled":                    s.options.EmailNotifications,
			"public_url":                 strings.TrimSpace(s.options.PublicURL),
			"notification_delay_seconds": int(s.options.NotificationDelay.Seconds()),
			"stats":                      emailStats,
		},
	})
}

func directorySize(path string) (int64, error) {
	if _, err := os.Stat(path); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}
	var size int64
	err := filepath.WalkDir(path, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			size += info.Size()
		}
		return nil
	})
	return size, err
}

func backupStatus(dir string) map[string]any {
	dir = defaultString(dir, defaultBackupDir)
	status := map[string]any{"path": dir, "latest_name": ""}
	info, err := snapshot.Latest(dir)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			status["error"] = err.Error()
		}
		return status
	}
	if info != nil {
		status["latest_name"] = info.Name()
		status["latest_path"] = filepath.Join(dir, info.Name())
		status["latest_at"] = info.ModTime().UTC()
	}
	return status
}

func (s *Server) handleAuditEvents(w http.ResponseWriter, r *http.Request) {
	_, ok := s.requireAdmin(w, r)
	if !ok {
		return
	}
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	limit, offset := paginationParams(r, 25, 100)
	page, err := s.store.ListAuditEventsPage(store.AuditEventFilter{
		Query:  r.URL.Query().Get("q"),
		Limit:  limit,
		Offset: offset,
	})
	if err != nil {
		respondStoreError(w, err)
		return
	}
	respondJSON(w, http.StatusOK, map[string]any{
		"events": page.Events,
		"total":  page.Total,
		"limit":  page.Limit,
		"offset": page.Offset,
	})
}
