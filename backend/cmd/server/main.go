// Command server is the Zmeet backend: a WebRTC signaling + presence relay,
// Google OAuth, and the built Astro frontend — all in one Go binary.
package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"zmeet-backend/internal/auth"
	"zmeet-backend/internal/config"
	signalsrv "zmeet-backend/internal/signal"
	"zmeet-backend/internal/store"
)

func main() {
	configPath := flag.String("config", envOr("ZMEET_CONFIG", "config.json"), "path to config.json")
	flag.Parse()

	cfg, err := config.Load(*configPath)
	if err != nil {
		panic(err)
	}

	if cfg.WebURL == "" {
		cfg.WebURL = cfg.PublicURL // unified mode: frontend served from the same origin
	}

	logger := newLogger(cfg.LogFormat, cfg.LogLevel)
	slog.SetDefault(logger)
	logger.Info("config loaded", "path", *configPath, "auth", cfg.AuthEnabled())

	if cfg.StaticDir != "" {
		if _, err := os.Stat(cfg.StaticDir); err != nil {
			logger.Warn("static dir not found — serving API/WS only", "dir", cfg.StaticDir, "hint", "run `npm run build`")
			cfg.StaticDir = ""
		}
	}

	ctx := context.Background()

	// Optional persistence + auth. The app runs fine for guests without them.
	var st *store.Store
	var authn *auth.Auth
	if cfg.DatabaseURL != "" {
		st, err = store.New(ctx, cfg.DatabaseURL)
		if err != nil {
			logger.Error("database unavailable — running without persistence/auth", "err", err)
		} else {
			defer st.Close()
			logger.Info("database connected")
		}
	}
	if st != nil && cfg.AuthEnabled() {
		authn = auth.New(cfg.Google.ClientID, cfg.Google.ClientSecret, cfg.PublicURL, cfg.WebURL, cfg.SessionSecret, st, cfg.RoleForEmail, logger)
		logger.Info("google oauth enabled", "redirect", strings.TrimRight(cfg.PublicURL, "/")+"/api/auth/google/callback", "web", cfg.WebURL)
	}

	srv := signalsrv.NewServer(cfg.StaticDir, cfg.WebURL, logger, authn, cfg.RoleForEmail)
	httpServer := &http.Server{
		Addr:        cfg.Addr,
		Handler:     srv.Handler(),
		ReadTimeout: 15 * time.Second,
		// WriteTimeout intentionally 0: signaling websockets are long-lived.
		IdleTimeout: 120 * time.Second,
	}

	go func() {
		logger.Info("zmeet backend listening", "addr", cfg.Addr, "static", cfg.StaticDir, "public", cfg.PublicURL)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("server error", "err", err)
			os.Exit(1)
		}
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	s := <-sig

	logger.Info("shutting down", "signal", s.String())
	shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := httpServer.Shutdown(shutCtx); err != nil {
		logger.Error("graceful shutdown failed", "err", err)
	}
}

func newLogger(format, level string) *slog.Logger {
	var lvl slog.Level
	switch strings.ToLower(level) {
	case "debug":
		lvl = slog.LevelDebug
	case "warn", "warning":
		lvl = slog.LevelWarn
	case "error":
		lvl = slog.LevelError
	default:
		lvl = slog.LevelInfo
	}
	opts := &slog.HandlerOptions{Level: lvl}
	var handler slog.Handler
	if strings.ToLower(format) == "json" {
		handler = slog.NewJSONHandler(os.Stdout, opts)
	} else {
		handler = slog.NewTextHandler(os.Stdout, opts)
	}
	return slog.New(handler)
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
