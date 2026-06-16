// Package config loads runtime settings from a JSON file (config.json).
package config

import (
	"encoding/json"
	"fmt"
	"os"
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
	// PublicURL is the origin the browser uses (used to build the OAuth
	// redirect URI). Dev: "http://localhost:4322". Prod: "https://zmeet.in".
	PublicURL string `json:"public_url"`

	LogFormat string `json:"log_format"`
	LogLevel  string `json:"log_level"`

	// DatabaseURL is a Postgres DSN. Empty disables persistence + auth.
	DatabaseURL string `json:"database_url"`
	// SessionSecret signs the auth session cookie (set any long random string).
	SessionSecret string `json:"session_secret"`

	Google Google `json:"google"`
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
