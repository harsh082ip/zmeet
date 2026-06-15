# Zmeet — meetings with a pulse

A Google-Meet-class video meeting app with a unique, classy / gen-z vibe.
Marketing site + in-room app are built with **Astro + Tailwind v4** (Vercel-inspired
design language, see `DESIGN.md`). The entire backend — signaling, presence, chat,
and serving the built frontend — is **one Go binary**.

```
┌─────────────────────────────┐        WebSocket /ws (signaling, chat, presence)
│  Browser (Astro + WebRTC)   │◀──────────────────────────────────────────────┐
│  • marketing site (/)       │        REST /api/rooms (create / lookup)       │
│  • in-room app (/room/<id>) │◀───────────────────────────────────────────┐  │
└──────────────┬──────────────┘        peer media flows P2P (WebRTC mesh)   │  │
               │ video/audio  ░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░  │  │
               ▼              (direct peer-to-peer, never touches server)   │  │
        other participants ◀──────────────────────────────────────────────┘  │
                                                                               │
        ┌──────────────────────────────────────────────────────────────────┐ │
        │  Go backend (cmd/server)  — serves dist/ + relays signaling ───────┘ │
        └──────────────────────────────────────────────────────────────────────┘
```

Media is **peer-to-peer** (WebRTC mesh). The Go server only relays the SDP/ICE
handshake + room events, so it stays light. For very large rooms this can later be
swapped for a Pion SFU without touching the client protocol.

## Features

- ⚡ **Instant rooms** — one tap, shareable link `zmeet.in/<code>`, no install, no sign-in.
- 🎥 Camera / mic / **screen share**, device pickers, mirrored self-view.
- 🟢 **Speaking detection**, active-speaker rings, pin-to-spotlight, auto grid layout.
- 💬 In-room **chat** with unread badges.
- 📝 **Live captions** (Web Speech API, broadcast to the room) — the recap story for the marketing site.
- 🎉 **Vibe reactions** (floating emoji) + ✋ raise hand.
- 👥 People panel with live mic/cam/hand presence.
- ⏱️ No time limits, keyboard shortcuts (`d` mic, `e` cam, `c` chat).

## Develop

Two terminals (the Astro dev server proxies `/api` + `/ws` to the Go backend):

```sh
# 1) backend (API + signaling only; frontend served by Astro in dev)
cd backend && go run ./cmd/server -static ""

# 2) frontend
npm install
npm run dev            # http://localhost:4321
```

Open two browser tabs at `http://localhost:4321`, click **New meeting** in one, then
paste the link into the other to test a real call. (Camera/mic require `localhost` or HTTPS.)

## Build & run (single binary)

```sh
npm run build                              # → dist/
cd backend
go build -o zmeet-server ./cmd/server
./zmeet-server -static ../dist -addr :8080 # serves everything on :8080
```

Then visit `http://localhost:8080`.

### Server flags / env

| Flag          | Env                | Default   | Purpose                                  |
| ------------- | ------------------ | --------- | ---------------------------------------- |
| `-addr`       | `ZMEET_ADDR`       | `:8080`   | listen address                           |
| `-static`     | `ZMEET_STATIC`     | `../dist` | built frontend dir (`""` = API/WS only)  |
| `-log-format` | `ZMEET_LOG_FORMAT` | `text`    | `text` (dev) or `json` (prod)            |
| `-log-level`  | `ZMEET_LOG_LEVEL`  | `info`    | `debug`, `info`, `warn`, `error`         |

Logging uses the stdlib `log/slog`. Each HTTP request is logged with method, path,
status, duration and client IP; room create / join / leave events are logged with
structured fields. `/healthz` and `/_astro/*` are logged at `debug` to keep `info` clean.

## Notes

- WebRTC NAT traversal uses public STUN. Cross-network calls behind strict NATs need a
  **TURN** server — add one to `ICE_SERVERS` in `src/scripts/room.ts` (e.g. a `pion/turn` instance).
- Live captions use the browser Web Speech API (best in Chromium).

## Layout

```
src/
  components/      marketing + shared UI (Nav, Hero, Features, …, Icon, Logo)
  layouts/         Layout.astro (fonts, meta, day/night theme)
  pages/
    index.astro    marketing landing
    room/[code].astro   in-room app shell (served for any code by Go)
  scripts/room.ts  WebRTC mesh + signaling client
  styles/global.css  Tailwind v4 theme tokens + components
backend/
  cmd/server/      entrypoint
  internal/signal/ hub (rooms/clients), ws server, message protocol
```
