// Command server is the Zmeet backend: a WebRTC signaling + presence relay
// that also serves the built Astro frontend, so the whole product is one Go binary.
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

	signalsrv "zmeet-backend/internal/signal"
)

func main() {
	addr := flag.String("addr", envOr("ZMEET_ADDR", ":8080"), "address to listen on")
	staticDir := flag.String("static", envOr("ZMEET_STATIC", "../dist"), "directory of the built frontend (dist), empty to disable")
	logFormat := flag.String("log-format", envOr("ZMEET_LOG_FORMAT", "text"), "log format: text or json")
	logLevel := flag.String("log-level", envOr("ZMEET_LOG_LEVEL", "info"), "log level: debug, info, warn, error")
	flag.Parse()

	logger := newLogger(*logFormat, *logLevel)
	slog.SetDefault(logger)

	if *staticDir != "" {
		if _, err := os.Stat(*staticDir); err != nil {
			logger.Warn("static dir not found — serving API/WS only", "dir", *staticDir, "hint", "run `npm run build`")
			*staticDir = ""
		}
	}

	srv := signalsrv.NewServer(*staticDir, logger)
	httpServer := &http.Server{
		Addr:        *addr,
		Handler:     srv.Handler(),
		ReadTimeout: 15 * time.Second,
		// WriteTimeout intentionally 0: signaling websockets are long-lived.
		IdleTimeout: 120 * time.Second,
	}

	go func() {
		logger.Info("zmeet backend listening", "addr", *addr, "static", *staticDir)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("server error", "err", err)
			os.Exit(1)
		}
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	s := <-sig

	logger.Info("shutting down", "signal", s.String())
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := httpServer.Shutdown(ctx); err != nil {
		logger.Error("graceful shutdown failed", "err", err)
	}
}

// newLogger builds a slog logger from the configured format and level.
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
