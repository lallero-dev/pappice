package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"pappice/internal/app"
)

func parseRuntimeConfig(name string, args []string, output io.Writer) (app.Config, int, bool) {
	cfg := app.DefaultConfig()
	cfg.Version = version
	fs := newConfigFlagSet(name, &cfg, output)
	code, ok := parseConfigFlags(fs, args, 0)
	return cfg, code, ok
}

func parseConfigFlags(fs *flag.FlagSet, args []string, maxArgs int) (int, bool) {
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0, false
		}
		return 2, false
	}
	if fs.NArg() > maxArgs {
		fmt.Fprintf(fs.Output(), "%s: unexpected argument %q\n", fs.Name(), fs.Arg(maxArgs))
		return 2, false
	}
	if err := loadDotEnv(".env"); err != nil {
		fmt.Fprintf(fs.Output(), "load .env: %v\n", err)
		return 1, false
	}
	applyEnv(fs)
	return 0, true
}

func dbFlagSet(name string, cfg *app.Config, output io.Writer) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(output)
	fs.Usage = func() {
		fmt.Fprintf(fs.Output(), "Usage: %s [flags]\n\nFlags:\n", name)
		fs.PrintDefaults()
	}
	fs.StringVar(&cfg.DBPath, "db", cfg.DBPath, "path to SQLite database file")
	return fs
}

func storageFlagSet(name string, cfg *app.Config, output io.Writer) *flag.FlagSet {
	fs := dbFlagSet(name, cfg, output)
	fs.StringVar(&cfg.UploadDir, "upload-dir", cfg.UploadDir, "directory for ticket attachment files")
	fs.StringVar(&cfg.BackupDir, "backup-dir", cfg.BackupDir, "directory where backup snapshots are stored")
	return fs
}

func newConfigFlagSet(name string, cfg *app.Config, output io.Writer) *flag.FlagSet {
	fs := storageFlagSet(name, cfg, output)
	fs.StringVar(&cfg.Addr, "addr", cfg.Addr, "HTTP listen address")
	fs.StringVar(&cfg.DebugAddr, "debug-addr", cfg.DebugAddr, "optional local-only pprof listen address; requires a debug build")
	fs.StringVar(&cfg.TLSCert, "tls-cert", cfg.TLSCert, "TLS certificate path")
	fs.StringVar(&cfg.TLSKey, "tls-key", cfg.TLSKey, "TLS private key path")
	fs.BoolVar(&cfg.TrustProxyHeaders, "trust-proxy-headers", cfg.TrustProxyHeaders, "trust X-Forwarded-* headers from a private reverse proxy")
	fs.BoolVar(&cfg.AllowInsecureWebhooks, "allow-insecure-webhooks", cfg.AllowInsecureWebhooks, "allow http webhook URLs")
	fs.BoolVar(&cfg.AllowPrivateWebhooks, "allow-private-webhooks", cfg.AllowPrivateWebhooks, "allow private/link-local webhook targets")
	fs.StringVar(&cfg.PublicURL, "public-url", cfg.PublicURL, "public base URL used in email notifications")
	fs.StringVar(&cfg.BrandName, "brand-name", cfg.BrandName, "display name for this Pappice instance")
	fs.StringVar(&cfg.BrandSubtitle, "brand-subtitle", cfg.BrandSubtitle, "short subtitle shown under the brand name")
	fs.StringVar(&cfg.BrandMark, "brand-mark", cfg.BrandMark, "short mark shown in the header")
	fs.StringVar(&cfg.BrandColor, "brand-color", cfg.BrandColor, "hex color for the brand mark")
	fs.DurationVar(&cfg.DomainEventRetention, "domain-event-retention", cfg.DomainEventRetention, "processed domain event retention; set 0 to disable pruning")
	fs.BoolVar(&cfg.EmailNotifications, "email-notifications", cfg.EmailNotifications, "enable email notification enqueueing and delivery")
	fs.StringVar(&cfg.SMTPHost, "smtp-host", cfg.SMTPHost, "SMTP host for email notifications")
	fs.IntVar(&cfg.SMTPPort, "smtp-port", cfg.SMTPPort, "SMTP port for email notifications")
	fs.StringVar(&cfg.SMTPUser, "smtp-user", cfg.SMTPUser, "SMTP username")
	fs.StringVar(&cfg.SMTPPassword, "smtp-password", cfg.SMTPPassword, "SMTP password")
	fs.StringVar(&cfg.SMTPFrom, "smtp-from", cfg.SMTPFrom, "sender address for email notifications")
	fs.StringVar(&cfg.SMTPTLSMode, "smtp-tls-mode", cfg.SMTPTLSMode, "SMTP TLS mode: starttls, tls, or none")
	fs.StringVar(&cfg.IMAP.Address, "imap-addr", cfg.IMAP.Address, "optional IMAP TLS host:port for requester replies")
	fs.StringVar(&cfg.IMAP.Username, "imap-user", cfg.IMAP.Username, "IMAP username")
	fs.StringVar(&cfg.IMAP.Password, "imap-password", cfg.IMAP.Password, "IMAP password or app password")
	fs.StringVar(&cfg.IMAP.Mailbox, "imap-mailbox", cfg.IMAP.Mailbox, "dedicated IMAP mailbox")
	fs.StringVar(&cfg.IMAP.ReplyAddress, "email-reply-address", cfg.IMAP.ReplyAddress, "receiving address supporting plus addressing")
	fs.StringVar(&cfg.IMAP.AuthservID, "imap-authserv-id", cfg.IMAP.AuthservID, "trusted receiving server's Authentication-Results identifier")
	fs.DurationVar(&cfg.NotificationDelay, "notification-delay", cfg.NotificationDelay, "delay before sending ticket notifications through email and webhooks")
	fs.DurationVar(&cfg.SessionTTL, "session-ttl", cfg.SessionTTL, "browser session lifetime")
	fs.Int64Var(&cfg.MaxUploadSize, "max-upload-size", cfg.MaxUploadSize, "maximum bytes per attachment")
	fs.IntVar(&cfg.MaxUploadFiles, "max-upload-files", cfg.MaxUploadFiles, "maximum files per upload request")
	fs.StringVar(&cfg.AllowedUploadTypes, "allowed-upload-types", cfg.AllowedUploadTypes, "comma-separated allowed attachment MIME types")
	fs.IntVar(&cfg.LoginRateLimit, "login-rate-limit", cfg.LoginRateLimit, "login attempts allowed per rate window and user/IP")
	fs.DurationVar(&cfg.LoginRateWindow, "login-rate-window", cfg.LoginRateWindow, "login rate limit window")
	fs.IntVar(&cfg.AccountLinkRateLimit, "account-link-rate-limit", cfg.AccountLinkRateLimit, "account link attempts allowed per rate window and token/IP")
	fs.DurationVar(&cfg.AccountLinkRateWindow, "account-link-rate-window", cfg.AccountLinkRateWindow, "account link rate limit window")
	return fs
}

// Explicit flags take precedence over their PAPPICE_* environment variables.
func applyEnv(fs *flag.FlagSet) {
	// Operational switches, especially restore confirmation, are CLI-only.
	explicit := map[string]bool{"yes": true, "dry-run": true}
	fs.Visit(func(f *flag.Flag) { explicit[f.Name] = true })
	fs.VisitAll(func(f *flag.Flag) {
		key := "PAPPICE_" + strings.ToUpper(strings.ReplaceAll(f.Name, "-", "_"))
		value := os.Getenv(key)
		if explicit[f.Name] || value == "" {
			return
		}
		switch f.Value.(flag.Getter).Get().(type) {
		case string:
			// Preserve whitespace in passwords and other strings.
		case bool:
			switch strings.ToLower(strings.TrimSpace(value)) {
			case "":
				return
			case "1", "true", "yes", "on":
				value = "true"
			default:
				value = "false"
			}
		case int, int64:
			// Environment integers are decimal, including those with leading zeroes.
			n, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
			if err != nil {
				return
			}
			value = strconv.FormatInt(n, 10)
		default:
			value = strings.TrimSpace(value)
		}
		if err := f.Value.Set(value); err != nil {
			_ = f.Value.Set(f.DefValue)
		}
	})
}
