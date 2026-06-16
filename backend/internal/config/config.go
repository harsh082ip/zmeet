// Package config loads runtime settings from a JSON file (config.json).
package config

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
)

type Google struct {
	ClientID     string `json:"client_id"`
	ClientSecret string `json:"client_secret"`
}

type Config struct {
	// Addr is the listen address, e.g. ":8080".
	Addr string `json:"addr"`
	// StaticDir is the built frontend dir ("" = API/WS only, for dev).
	StaticDir string `json:"static_dir"`
	// PublicURL is the backend's own public origin — used to build the OAuth
	// redirect URI. Dev: "http://localhost:4321". Prod: "https://api.zmeet.online".
	PublicURL string `json:"public_url"`
	// WebURL is the frontend origin — used for CORS and the post-login landing.
	// Empty defaults to PublicURL (unified/dev). Prod (split): "https://zmeet.online".
	WebURL string `json:"web_url"`

	LogFormat string `json:"log_format"`
	LogLevel  string `json:"log_level"`

	// DatabaseURL is a Postgres DSN. Empty disables persistence + auth.
	DatabaseURL string `json:"database_url"`
	// SessionSecret signs the auth session cookie (set any long random string).
	SessionSecret string `json:"session_secret"`

	Google Google `json:"google"`

	// AdminEmails get host powers in any room (mute/cam/lock/kick others).
	AdminEmails []string `json:"admin_emails"`
	// UserEmails is the explicit member list (informational allowlist for now).
	UserEmails []string `json:"user_emails"`
}

// RoleForEmail returns "admin" (in AdminEmails), "user" (in UserEmails), or ""
// for everyone else — including guests and signed-in-but-unlisted accounts.
// An empty role means "not a member": invite-only, cannot create or join.
func (c *Config) RoleForEmail(email string) string {
	e := strings.ToLower(strings.TrimSpace(email))
	if e == "" {
		return ""
	}
	for _, a := range c.AdminEmails {
		if strings.EqualFold(strings.TrimSpace(a), e) {
			return "admin"
		}
	}
	for _, u := range c.UserEmails {
		if strings.EqualFold(strings.TrimSpace(u), e) {
			return "user"
		}
	}
	return ""
}

// IsMember reports whether the email may use Zmeet (admin or listed user).
func (c *Config) IsMember(email string) bool {
	return c.RoleForEmail(email) != ""
}

// Load reads config.json from path, applying defaults for missing fields.
// A missing file is not an error — defaults are used (useful for `go run`).
func Load(path string) (*Config, error) {
	cfg := &Config{
		Addr:      ":8080",
		StaticDir: "../dist",
		PublicURL: "http://localhost:8080",
		LogFormat: "text",
		LogLevel:  "info",
	}

	b, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return cfg, nil
		}
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	if err := json.Unmarshal(b, cfg); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	return cfg, nil
}

// AuthEnabled reports whether Google OAuth is fully configured.
func (c *Config) AuthEnabled() bool {
	return c.DatabaseURL != "" && c.Google.ClientID != "" && c.Google.ClientSecret != "" && c.SessionSecret != ""
}
