package main

import (
	"fmt"
	"io"
	"strings"

	"pappice/internal/app"
	"pappice/internal/store"
)

func runDB(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printDBUsage(stdout)
		return 0
	}
	command, commandArgs := args[0], args[1:]
	switch command {
	case "status":
		return runDBStatus(commandArgs, stdout, stderr)
	case "migrate":
		return runDBMigrate(commandArgs, stdout, stderr)
	default:
		fmt.Fprintf(stderr, "pappice db: unknown command %q\n\n", command)
		printDBUsage(stderr)
		return 2
	}
}

func printDBUsage(w io.Writer) {
	fmt.Fprintln(w, "Usage:")
	fmt.Fprintln(w, "  pappice db status [flags]          Show schema version and pending migrations")
	fmt.Fprintln(w, "  pappice db migrate [flags]         Apply pending database migrations")
	fmt.Fprintln(w)
	fmt.Fprintln(w, "Run \"pappice db status -h\" or \"pappice db migrate -h\" for flags.")
}

func runDBStatus(args []string, stdout, stderr io.Writer) int {
	cfg := app.DefaultConfig()
	fs := dbFlagSet("pappice db status", &cfg, stderr)
	if code, ok := parseConfigFlags(fs, args, 0); !ok {
		return code
	}
	status, err := store.InspectMigration(cfg.DBPath)
	if err != nil {
		fmt.Fprintf(stderr, "pappice db status: %v\n", err)
		return 1
	}
	printMigrationStatus(stdout, status)
	if status.CurrentVersion > status.TargetVersion {
		return 1
	}
	return 0
}

func runDBMigrate(args []string, stdout, stderr io.Writer) int {
	cfg := app.DefaultConfig()
	fs := dbFlagSet("pappice db migrate", &cfg, stderr)
	dryRun := fs.Bool("dry-run", false, "validate migrations on a temporary database copy")
	if code, ok := parseConfigFlags(fs, args, 0); !ok {
		return code
	}
	result, err := store.Migrate(cfg.DBPath, store.MigrationOptions{DryRun: *dryRun})
	if err != nil {
		fmt.Fprintf(stderr, "pappice db migrate: %v\n", err)
		return 1
	}
	printMigrationResult(stdout, result)
	return 0
}

func printMigrationStatus(w io.Writer, status store.MigrationStatus) {
	fmt.Fprintln(w, "Pappice database")
	fmt.Fprintf(w, "Path: %s\n", status.Path)
	fmt.Fprintf(w, "Schema: %d / %d\n", status.CurrentVersion, status.TargetVersion)
	switch {
	case status.Empty:
		fmt.Fprintln(w, "Status: empty; current schema will be installed on first start or migrate")
	case status.CurrentVersion > status.TargetVersion:
		fmt.Fprintln(w, "Status: too new for this Pappice binary")
	case len(status.Pending) == 0:
		fmt.Fprintln(w, "Status: current")
	default:
		fmt.Fprintln(w, "Status: migration required")
		printMigrationList(w, "Pending", status.Pending)
	}
}

func printMigrationResult(w io.Writer, result store.MigrationResult) {
	if result.DryRun {
		fmt.Fprintln(w, "Dry-run succeeded. Database was not changed.")
	} else {
		fmt.Fprintln(w, "Migration succeeded.")
	}
	if result.Initialized {
		fmt.Fprintln(w, "Initialized current schema.")
	}
	if len(result.Applied) == 0 {
		fmt.Fprintln(w, "Applied: none")
		return
	}
	printMigrationList(w, "Applied", result.Applied)
}

func printMigrationList(w io.Writer, label string, migrations []store.MigrationInfo) {
	fmt.Fprintf(w, "%s:\n", label)
	for _, item := range migrations {
		fmt.Fprintf(w, "  %03d %s\n", item.Version, strings.ReplaceAll(item.Name, "_", "-"))
	}
}
