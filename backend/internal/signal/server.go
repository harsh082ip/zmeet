package signal

import (
	"bufio"
	"encoding/json"
	"errors"
	"log/slog"
	"math/rand"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/gorilla/websocket"

	"zmeet-backend/internal/auth"
)

// Server bundles the signaling hub with HTTP handlers and static file serving.
type Server struct {
	hub       *Hub
	staticDir string
	roomShell []byte // the built room SPA shell, served for any /room/<code>
	upgrader  websocket.Upgrader
	log       *slog.Logger
	auth      *auth.Auth                // nil when OAuth isn't configured
	roleOf    func(email string) string // email → "admin" | "user"
	webOrigin string                    // frontend origin allowed for credentialed CORS
}

func NewServer(staticDir, webOrigin string, logger *slog.Logger, authn *auth.Auth, roleOf func(string) string) *Server {
	if logger == nil {
		logger = slog.Default()
	}
	if roleOf == nil {
		roleOf = func(string) string { return "user" }
	}
	s := &Server{
		hub:       NewHub(logger),
		staticDir: staticDir,
		webOrigin: strings.TrimRight(webOrigin, "/"),
		log:       logger,
		auth:      authn,
		roleOf:    roleOf,
		upgrader: websocket.Upgrader{
			ReadBufferSize:  4096,
			WriteBufferSize: 4096,
			// Same-origin in production (Go serves the frontend); permissive for dev.
			CheckOrigin: func(r *http.Request) bool { return true },
		},
	}
	s.loadRoomShell()
	return s
}

// loadRoomShell finds the built room page (dist/room/<sentinel>/index.html).
func (s *Server) loadRoomShell() {
	if s.staticDir == "" {
		return
	}
	matches, _ := filepath.Glob(filepath.Join(s.staticDir, "room", "*", "index.html"))
	if len(matches) == 0 {
		matches, _ = filepath.Glob(filepath.Join(s.staticDir, "room", "index.html"))
	}
	if len(matches) > 0 {
		if b, err := os.ReadFile(matches[0]); err == nil {
			s.roomShell = b
			s.log.Info("room shell loaded", "path", matches[0], "bytes", len(b))
			return
		}
	}
	s.log.Warn("room shell not found — /room/<code> will 404 until built", "static", s.staticDir)
}

// Handler builds the top-level HTTP mux wrapped with access logging + CORS.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", s.handleHealth)
	mux.HandleFunc("/api/rooms", s.handleRooms)
	mux.HandleFunc("/api/rooms/", s.handleRoomInfo)
	mux.HandleFunc("/ws", s.handleWS)
	if s.auth != nil {
		s.auth.Register(mux)
	} else {
		mux.HandleFunc("/api/auth/me", func(w http.ResponseWriter, r *http.Request) {
			writeJSON(w, http.StatusOK, map[string]any{"authenticated": false, "google_enabled": false})
		})
	}
	mux.HandleFunc("/room/", s.handleRoomShell)
	mux.HandleFunc("/room", s.handleRoomShell)
	mux.HandleFunc("/", s.handleStatic)
	return s.logRequests(s.withCORS(mux))
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "rooms": s.hub.roomCount()})
}

// POST /api/rooms — mint a fresh room code.
// GET  /api/rooms — lightweight liveness for the launcher.
func (s *Server) handleRooms(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
		// Only members may create a meeting when auth is configured.
		if s.auth != nil && s.roleOf(s.auth.EmailForRequest(r)) == "" {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "invite-only"})
			return
		}
		code := s.uniqueCode()
		s.hub.GetOrCreate(code)
		s.log.Info("room minted", "room", code)
		writeJSON(w, http.StatusOK, map[string]any{
			"code": code,
			"url":  "/room/" + code,
		})
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// GET /api/rooms/{code} — info about a room (does it exist, how many in it).
func (s *Server) handleRoomInfo(w http.ResponseWriter, r *http.Request) {
	code := strings.TrimPrefix(r.URL.Path, "/api/rooms/")
	code = strings.Trim(code, "/")
	if code == "" {
		http.Error(w, "missing code", http.StatusBadRequest)
		return
	}
	room, ok := s.hub.Get(code)
	resp := map[string]any{"code": code, "exists": ok, "participants": 0}
	if ok {
		resp["participants"] = room.count()
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	code := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("room")))
	if code == "" {
		http.Error(w, "missing room", http.StatusBadRequest)
		return
	}
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	if name == "" {
		name = "Guest"
	}
	if len(name) > 48 {
		name = name[:48]
	}

	// Resolve identity + role from the session cookie BEFORE upgrading (the
	// websocket carries no auth of its own). Role is server-assigned and trusted.
	email := ""
	if s.auth != nil {
		email = s.auth.EmailForRequest(r)
	}
	role := s.roleOf(email)

	// When auth is configured, only members (admin/user) may join. Guests and
	// signed-in-but-unlisted accounts are turned away (invite-only). When auth
	// is off entirely, it's open/guest mode.
	if s.auth != nil {
		if role == "" {
			http.Error(w, "Zmeet is invite-only — request access", http.StatusForbidden)
			return
		}
	} else {
		role = "user"
	}

	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		s.log.Warn("websocket upgrade failed", "room", code, "remote", clientIP(r), "err", err)
		return // upgrader already wrote the error
	}

	room := s.hub.GetOrCreate(code)
	s.hub.register(room, conn, name, role, email)
}

// handleRoomShell serves the built room SPA for any /room or /room/<code> path.
func (s *Server) handleRoomShell(w http.ResponseWriter, r *http.Request) {
	if len(s.roomShell) == 0 {
		http.Error(w, "room app not built — run `npm run build`", http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(s.roomShell)
}

// handleStatic serves the built marketing site from dist/.
func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if s.staticDir == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"service": "zmeet-backend",
			"hint":    "frontend not built; run `npm run build` and pass -static ./dist",
		})
		return
	}
	http.FileServer(http.Dir(s.staticDir)).ServeHTTP(w, r)
}

// ── middleware ──

// statusRecorder captures the response status while transparently supporting
// Hijack (needed by the websocket upgrader) and Flush.
type statusRecorder struct {
	http.ResponseWriter
	status int
	wrote  bool
}

func (r *statusRecorder) WriteHeader(code int) {
	if !r.wrote {
		r.status = code
		r.wrote = true
	}
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Write(b []byte) (int, error) {
	if !r.wrote {
		r.status = http.StatusOK
		r.wrote = true
	}
	return r.ResponseWriter.Write(b)
}

func (r *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if h, ok := r.ResponseWriter.(http.Hijacker); ok {
		return h.Hijack()
	}
	return nil, nil, errors.New("hijack unsupported")
}

func (r *statusRecorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// logRequests emits one structured access-log line per HTTP request. The /ws
// path is passed straight through (its lifecycle is logged by the hub) so the
// websocket hijack is never wrapped.
func (s *Server) logRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ws" {
			next.ServeHTTP(w, r)
			return
		}
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)

		level := slog.LevelInfo
		switch {
		case r.URL.Path == "/healthz" || strings.HasPrefix(r.URL.Path, "/_astro/") || strings.HasPrefix(r.URL.Path, "/favicon"):
			level = slog.LevelDebug
		case rec.status >= 500:
			level = slog.LevelError
		case rec.status >= 400:
			level = slog.LevelWarn
		}

		s.log.LogAttrs(r.Context(), level, "http request",
			slog.String("method", r.Method),
			slog.String("path", r.URL.Path),
			slog.Int("status", rec.status),
			slog.Int64("dur_ms", time.Since(start).Milliseconds()),
			slog.String("remote", clientIP(r)),
		)
	})
}

// ── helpers ──

func (s *Server) uniqueCode() string {
	for i := 0; i < 8; i++ {
		code := genCode()
		if _, exists := s.hub.Get(code); !exists {
			return code
		}
	}
	return genCode()
}

// genCode mirrors the client format: abc-defg-hij (no l/o for legibility).
func genCode() string {
	const alpha = "abcdefghijkmnpqrstuvwxyz"
	block := func(n int) string {
		b := make([]byte, n)
		for i := range b {
			b[i] = alpha[rand.Intn(len(alpha))]
		}
		return string(b)
	}
	return block(3) + "-" + block(4) + "-" + block(3)
}

func clientIP(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		if i := strings.IndexByte(xff, ','); i >= 0 {
			return strings.TrimSpace(xff[:i])
		}
		return strings.TrimSpace(xff)
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// withCORS allows credentialed requests from the configured frontend origin.
// (A specific origin + Allow-Credentials is required — "*" can't be used with cookies.)
func (s *Server) withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if s.webOrigin != "" && origin == s.webOrigin {
			w.Header().Set("Access-Control-Allow-Origin", s.webOrigin)
			w.Header().Set("Access-Control-Allow-Credentials", "true")
			w.Header().Set("Vary", "Origin")
		}
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
