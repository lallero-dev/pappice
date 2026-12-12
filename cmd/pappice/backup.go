package main

import (
	"fmt"
	"io"
	"os"
	"strings"

	"pappice/internal/app"
	backupops "pappice/internal/backup"
)

func runBackup(args []string, stdout, stderr io.Writer) int {
	cfg := app.DefaultConfig()
	fs := storageFlagSet("pappice backup", &cfg, stderr)
	if code, ok := parseConfigFlags(fs, args, 0); !ok {
		return code
	}
	result, err := backupops.Create(backupops.Config{
		DBPath:    cfg.DBPath,
		UploadDir: cfg.UploadDir,
		BackupDir: cfg.BackupDir,
	})
	if err != nil {
		fmt.Fprintf(stderr, "pappice backup: %v\n", err)
		return 1
	}
	fmt.Fprintf(stdout, "Backup created: %s\n", result.Path)
	fmt.Fprintf(stdout, "Database: %s\n", result.DatabasePath)
	if result.HasUploads {
		fmt.Fprintf(stdout, "Uploads: %s\n", result.UploadArchivePath)
	} else {
		fmt.Fprintln(stdout, "Uploads: none")
	}
	fmt.Fprintf(stdout, "Restore with: pappice restore %s\n", result.Path)
	return 0
}

func runRestore(args []string, stdout, stderr io.Writer) int {
	cfg := app.DefaultConfig()
	fs := storageFlagSet("pappice restore", &cfg, stderr)
	fs.Usage = func() {
		fmt.Fprintln(fs.Output(), "Usage: pappice restore [flags] [latest|backup-path]\n\nFlags:")
		fs.PrintDefaults()
	}
	var assumeYes bool
	fs.BoolVar(&assumeYes, "yes", false, "restore without interactive confirmation")
	if code, ok := parseConfigFlags(fs, args, 1); !ok {
		return code
	}
	backupPath, err := backupops.ResolvePath(cfg.BackupDir, fs.Arg(0))
	if err != nil {
		fmt.Fprintf(stderr, "pappice restore: %v\n", err)
		return 1
	}
	if !assumeYes && !confirmRestore(stdout, backupPath, cfg) {
		fmt.Fprintln(stderr, "pappice restore: restore cancelled")
		return 1
	}
	result, err := backupops.Restore(backupops.RestoreConfig{
		DBPath:     cfg.DBPath,
		UploadDir:  cfg.UploadDir,
		BackupDir:  cfg.BackupDir,
		BackupPath: backupPath,
	})
	if err != nil {
		fmt.Fprintf(stderr, "pappice restore: %v\n", err)
		return 1
	}
	fmt.Fprintf(stdout, "Restore complete from: %s\n", result.BackupPath)
	fmt.Fprintf(stdout, "Previous database files saved in: %s\n", result.DatabaseSafetyDir)
	fmt.Fprintf(stdout, "Previous uploads saved in: %s\n", result.UploadSafetyDir)
	return 0
}

func confirmRestore(stdout io.Writer, backupPath string, cfg app.Config) bool {
	fmt.Fprintln(stdout, "Stop Pappice before restoring. This will replace:")
	fmt.Fprintf(stdout, "  DB:      %s\n", cfg.DBPath)
	fmt.Fprintf(stdout, "  Uploads: %s\n", cfg.UploadDir)
	fmt.Fprintf(stdout, "Restore from %s? [y/N] ", backupPath)
	var answer string
	if _, err := fmt.Fscan(os.Stdin, &answer); err != nil {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(answer)) {
	case "y", "yes":
		return true
	default:
		return false
	}
}
