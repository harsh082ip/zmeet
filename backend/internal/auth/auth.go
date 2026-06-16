// Package auth implements Google OAuth login with a signed session cookie.
package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"

	"zmeet-backend/internal/store"
)

const (
	sessionCookie = "zmeet_session"
	stateCookie   = "zmeet_oauth_state"
	returnCookie  = "zmeet_return"
	sessionTTL    = 30 * 24 * time.Hour
	userinfoURL   = "https://openidconnect.googleapis.com/v1/userinfo"
)

// safeReturn keeps redirects same-origin: only relative paths, never "//host".
func safeReturn(p string) string {
	if p == "" || !strings.HasPrefix(p, "/") || strings.HasPrefix(p, "//") {
		return "/"
	}
	return p
}

type Auth struct {
	oauth  *oauth2.Config
	store  *store.Store
	secret []byte
	public string // backend origin (redirect URI lives here)
	web    string // frontend origin (post-login landing)
	secure bool
	roleOf func(email string) string // "admin" | "user" | "" (not a member)
	log    *slog.Logger
}

func New(clientID, clientSecret, publicURL, webURL, sessionSecret string, st *store.Store, roleOf func(string) string, logger *slog.Logger) *Auth {
	public := strings.TrimRight(publicURL, "/")
	web := strings.TrimRight(webURL, "/")
	if web == "" {
		web = public
	}
	if roleOf == nil {
		roleOf = func(string) string { return "" }
	}
	return &Auth{
		oauth: &oauth2.Config{
			ClientID:     clientID,
			ClientSecret: clientSecret,
			RedirectURL:  public + "/api/auth/google/callback",
			Scopes:       []string{"openid", "email", "profile"},
			Endpoint:     google.Endpoint,
		},
		store:  st,
		secret: []byte(sessionSecret),
		public: public,
		web:    web,
		secure: strings.HasPrefix(public, "https"),
		roleOf: roleOf,
		log:    logger,
	}
}

// Register wires the auth endpoints onto the mux.
func (a *Auth) Register(mux *http.ServeMux) {
	mux.HandleFunc("/api/auth/google/login", a.handleLogin)
	mux.HandleFunc("/api/auth/google/callback", a.handleCallback)
	mux.HandleFunc("/api/auth/me", a.handleMe)
	mux.HandleFunc("/api/auth/logout", a.handleLogout)
	mux.HandleFunc("/api/invite-request", a.handleInviteRequest)
}

func (a *Auth) handleLogin(w http.ResponseWriter, r *http.Request) {
	state := randToken()
	http.SetCookie(w, &http.Cookie{
		Name: stateCookie, Value: state, Path: "/", MaxAge: 600,
		HttpOnly: true, Secure: a.secure, SameSite: http.SameSiteLaxMode,
	})
	// Remember where to land afterwards (e.g. back to the room they were in).
	http.SetCookie(w, &http.Cookie{
		Name: returnCookie, Value: safeReturn(r.URL.Query().Get("return")), Path: "/", MaxAge: 600,
		HttpOnly: true, Secure: a.secure, SameSite: http.SameSiteLaxMode,
	})

	opts := []oauth2.AuthCodeOption{oauth2.AccessTypeOnline}
	// "Switch account" forces Google's account chooser.
	if p := r.URL.Query().Get("prompt"); p == "select_account" || p == "consent" {
		opts = append(opts, oauth2.SetAuthURLParam("prompt", p))
	}
	http.Redirect(w, r, a.oauth.AuthCodeURL(state, opts...), http.StatusFound)
}

func (a *Auth) returnDest(r *http.Request) string {
	if c, err := r.Cookie(returnCookie); err == nil {
		return a.web + safeReturn(c.Value)
	}
	return a.web + "/"
}

func (a *Auth) handleCallback(w http.ResponseWriter, r *http.Request) {
	c, err := r.Cookie(stateCookie)
	if err != nil || c.Value == "" || c.Value != r.URL.Query().Get("state") {
		http.Error(w, "invalid oauth state", http.StatusBadRequest)
		return
	}
	a.clear(w, stateCookie)

	tok, err := a.oauth.Exchange(r.Context(), r.URL.Query().Get("code"))
	if err != nil {
		a.log.Warn("oauth exchange failed", "err", err)
		http.Redirect(w, r, a.web+"/?auth=error", http.StatusFound)
		return
	}

	resp, err := a.oauth.Client(r.Context(), tok).Get(userinfoURL)
	if err != nil {
		a.log.Warn("userinfo fetch failed", "err", err)
		http.Redirect(w, r, a.web+"/?auth=error", http.StatusFound)
		return
	}
	defer resp.Body.Close()

	var info struct {
		Sub     string `json:"sub"`
		Email   string `json:"email"`
		Name    string `json:"name"`
		Picture string `json:"picture"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil || info.Sub == "" {
		http.Redirect(w, r, a.web+"/?auth=error", http.StatusFound)
		return
	}

	u, err := a.store.UpsertGoogleUser(r.Context(), info.Sub, info.Email, info.Name, info.Picture)
	if err != nil {
		a.log.Error("upsert user failed", "err", err)
		http.Redirect(w, r, a.web+"/?auth=error", http.StatusFound)
		return
	}

	a.setSession(w, u.ID)
	a.log.Info("user signed in", "user", u.ID, "email", u.Email)
	dest := a.returnDest(r)
	a.clear(w, returnCookie)
	http.Redirect(w, r, dest, http.StatusFound)
}

func (a *Auth) handleMe(w http.ResponseWriter, r *http.Request) {
	resp := map[string]any{"authenticated": false, "google_enabled": true}
	if uid, ok := a.currentUser(r); ok {
		if u, err := a.store.GetUser(r.Context(), uid); err == nil {
			role := a.roleOf(u.Email)
			resp["authenticated"] = true
			resp["user"] = u
			resp["role"] = role
			resp["member"] = role != "" // false = invite-only, can't create/join
		}
	}
	writeJSON(w, resp)
}

// handleInviteRequest records an access request from a signed-in non-member.
func (a *Auth) handleInviteRequest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	uid, ok := a.currentUser(r)
	if !ok {
		writeJSONStatus(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "sign in first"})
		return
	}
	u, err := a.store.GetUser(r.Context(), uid)
	if err != nil {
		writeJSONStatus(w, http.StatusUnauthorized, map[string]any{"ok": false})
		return
	}
	if a.roleOf(u.Email) != "" {
		writeJSON(w, map[string]any{"ok": true, "member": true}) // already allowed
		return
	}
	if err := a.store.RequestInvite(r.Context(), u.Email, u.Name, u.Picture); err != nil {
		a.log.Error("invite request failed", "email", u.Email, "err", err)
		writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"ok": false})
		return
	}
	a.log.Info("invite requested", "email", u.Email, "name", u.Name)
	writeJSON(w, map[string]any{"ok": true})
}

func (a *Auth) handleLogout(w http.ResponseWriter, r *http.Request) {
	a.clear(w, sessionCookie)
	if r.Method == http.MethodGet {
		http.Redirect(w, r, a.web+safeReturn(r.URL.Query().Get("return")), http.StatusFound)
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

// ── session cookie (HMAC-signed) ──

func (a *Auth) setSession(w http.ResponseWriter, uid string) {
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    a.sign(uid),
		Path:     "/",
		MaxAge:   int(sessionTTL.Seconds()),
		HttpOnly: true,
		Secure:   a.secure,
		SameSite: http.SameSiteLaxMode,
	})
}

// EmailForRequest resolves the signed-in user's email from the session cookie,
// or "" for guests. Used to assign roles on the signaling websocket.
func (a *Auth) EmailForRequest(r *http.Request) string {
	uid, ok := a.currentUser(r)
	if !ok {
		return ""
	}
	u, err := a.store.GetUser(r.Context(), uid)
	if err != nil {
		return ""
	}
	return u.Email
}

func (a *Auth) currentUser(r *http.Request) (string, bool) {
	c, err := r.Cookie(sessionCookie)
	if err != nil {
		return "", false
	}
	return a.verify(c.Value)
}

func (a *Auth) sign(uid string) string {
	payload := fmt.Sprintf("%s|%d", uid, time.Now().Add(sessionTTL).Unix())
	mac := hmac.New(sha256.New, a.secret)
	mac.Write([]byte(payload))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return base64.RawURLEncoding.EncodeToString([]byte(payload)) + "." + sig
}

func (a *Auth) verify(token string) (string, bool) {
	parts := strings.SplitN(token, ".", 2)
	if len(parts) != 2 {
		return "", false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", false
	}
	mac := hmac.New(sha256.New, a.secret)
	mac.Write(payload)
	expected := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(expected), []byte(parts[1])) {
		return "", false
	}
	fields := strings.SplitN(string(payload), "|", 2)
	if len(fields) != 2 {
		return "", false
	}
	exp, err := strconv.ParseInt(fields[1], 10, 64)
	if err != nil || time.Now().Unix() > exp {
		return "", false
	}
	return fields[0], true
}

func (a *Auth) clear(w http.ResponseWriter, name string) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   a.secure,
		SameSite: http.SameSiteLaxMode,
	})
}

func randToken() string {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func writeJSON(w http.ResponseWriter, v any) {
	writeJSONStatus(w, http.StatusOK, v)
}

func writeJSONStatus(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
