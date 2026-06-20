package signal

import (
	"encoding/json"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
)

const (
	writeWait  = 10 * time.Second
	pongWait   = 60 * time.Second
	pingPeriod = (pongWait * 9) / 10
	// Large enough for collaborative whiteboard updates (incl. pasted images,
	// which Excalidraw inlines as data URLs) on top of ordinary signaling.
	maxMessageSize = 4 * 1024 * 1024
	sendBuffer     = 64
)

// Client is a single websocket connection inside a room.
type Client struct {
	ID    string
	Name  string
	Role  string // "admin" | "user" — assigned server-side from the session
	Email string

	room *Room
	conn *websocket.Conn
	send chan []byte

	mu    sync.RWMutex
	state json.RawMessage // last known presence (mic/cam/hand/...)
}

func (c *Client) getState() json.RawMessage {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.state
}

func (c *Client) setState(s json.RawMessage) {
	c.mu.Lock()
	c.state = s
	c.mu.Unlock()
}

// enqueue tries to deliver bytes to the client without blocking the caller.
// A client that can't keep up gets dropped — its read pump will clean up.
func (c *Client) enqueue(b []byte) {
	select {
	case c.send <- b:
	default:
		// Slow consumer: close the send channel to force teardown.
		close(c.send)
		c.send = nil
	}
}

// Room is a set of clients sharing a meeting code.
type Room struct {
	Code      string
	CreatedAt time.Time

	mu      sync.RWMutex
	clients map[string]*Client

	// Collaborative whiteboard state, kept for the room's lifetime.
	wbMu         sync.RWMutex
	wbActive     bool
	wbBackground string                     // canvas background colour (shared)
	wbElements   map[string]wbElement       // element id -> latest element
	wbFiles      map[string]json.RawMessage // file id -> file blob (e.g. images)
}

// wbElement stores a single Excalidraw element plus its version for
// last-write-wins reconciliation when updates arrive out of order.
type wbElement struct {
	raw     json.RawMessage
	version int
}

func newRoom(code string) *Room {
	return &Room{
		Code:       code,
		CreatedAt:  time.Now(),
		clients:    make(map[string]*Client),
		wbElements: make(map[string]wbElement),
		wbFiles:    make(map[string]json.RawMessage),
	}
}

// setWBActive flips the room-wide board visibility flag (state is retained).
func (r *Room) setWBActive(v bool) {
	r.wbMu.Lock()
	r.wbActive = v
	r.wbMu.Unlock()
}

// applyWBUpdate merges changed elements/files into the stored board, keeping
// the highest-versioned copy of each element.
func (r *Room) applyWBUpdate(payload json.RawMessage) {
	var u struct {
		Elements   []json.RawMessage          `json:"elements"`
		Files      map[string]json.RawMessage `json:"files"`
		Background string                     `json:"background"`
	}
	if err := json.Unmarshal(payload, &u); err != nil {
		return
	}
	r.wbMu.Lock()
	defer r.wbMu.Unlock()
	r.wbActive = true
	if u.Background != "" {
		r.wbBackground = u.Background
	}
	for _, el := range u.Elements {
		var h struct {
			ID      string `json:"id"`
			Version int    `json:"version"`
		}
		if json.Unmarshal(el, &h) != nil || h.ID == "" {
			continue
		}
		if cur, ok := r.wbElements[h.ID]; ok && cur.version > h.Version {
			continue // we already have a newer copy
		}
		r.wbElements[h.ID] = wbElement{raw: el, version: h.Version}
	}
	for id, f := range u.Files {
		r.wbFiles[id] = f
	}
}

// clearWB wipes all board content (visibility flag is left untouched).
func (r *Room) clearWB() {
	r.wbMu.Lock()
	r.wbElements = make(map[string]wbElement)
	r.wbFiles = make(map[string]json.RawMessage)
	r.wbMu.Unlock()
}

// wbSnapshot serialises the full current board for a joiner, or returns nil if
// there's nothing to replay.
func (r *Room) wbSnapshot() json.RawMessage {
	r.wbMu.RLock()
	defer r.wbMu.RUnlock()
	if !r.wbActive && len(r.wbElements) == 0 {
		return nil
	}
	els := make([]json.RawMessage, 0, len(r.wbElements))
	for _, e := range r.wbElements {
		els = append(els, e.raw)
	}
	out, _ := json.Marshal(struct {
		Active     bool                       `json:"active"`
		Background string                     `json:"background,omitempty"`
		Elements   []json.RawMessage          `json:"elements"`
		Files      map[string]json.RawMessage `json:"files"`
	}{r.wbActive, r.wbBackground, els, r.wbFiles})
	return out
}

func (r *Room) snapshot() []PeerInfo {
	r.mu.RLock()
	defer r.mu.RUnlock()
	peers := make([]PeerInfo, 0, len(r.clients))
	for _, c := range r.clients {
		peers = append(peers, PeerInfo{ID: c.ID, Name: c.Name, Role: c.Role, State: c.getState()})
	}
	return peers
}

func (r *Room) count() int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return len(r.clients)
}

// add inserts the client and returns the peers that were already present.
func (r *Room) add(c *Client) []PeerInfo {
	existing := r.snapshot()
	r.mu.Lock()
	r.clients[c.ID] = c
	r.mu.Unlock()
	return existing
}

func (r *Room) remove(id string) {
	r.mu.Lock()
	delete(r.clients, id)
	r.mu.Unlock()
}

func (r *Room) sendTo(id string, b []byte) {
	r.mu.RLock()
	c := r.clients[id]
	r.mu.RUnlock()
	if c != nil {
		c.enqueue(b)
	}
}

func (r *Room) broadcast(exceptID string, b []byte) {
	r.mu.RLock()
	targets := make([]*Client, 0, len(r.clients))
	for id, c := range r.clients {
		if id != exceptID {
			targets = append(targets, c)
		}
	}
	r.mu.RUnlock()
	for _, c := range targets {
		c.enqueue(b)
	}
}

// Hub owns every active room.
type Hub struct {
	mu    sync.RWMutex
	rooms map[string]*Room
	log   *slog.Logger
}

func NewHub(logger *slog.Logger) *Hub {
	if logger == nil {
		logger = slog.Default()
	}
	return &Hub{rooms: make(map[string]*Room), log: logger}
}

func (h *Hub) roomCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.rooms)
}

func (h *Hub) GetOrCreate(code string) *Room {
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.rooms[code]
	if !ok {
		r = newRoom(code)
		h.rooms[code] = r
		h.log.Info("room created", "room", code)
	}
	return r
}

func (h *Hub) Get(code string) (*Room, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	r, ok := h.rooms[code]
	return r, ok
}

func (h *Hub) dropIfEmpty(code string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if r, ok := h.rooms[code]; ok && r.count() == 0 {
		delete(h.rooms, code)
		h.log.Debug("room closed", "room", code)
	}
}

// register wires a fresh connection into a room and starts its pumps.
func (h *Hub) register(room *Room, conn *websocket.Conn, name, role, email string) *Client {
	c := &Client{
		ID:    uuid.NewString(),
		Name:  name,
		Role:  role,
		Email: email,
		room:  room,
		conn:  conn,
		send:  make(chan []byte, sendBuffer),
	}

	existing := room.add(c)

	// Tell the newcomer who is already here (and their own role).
	c.enqueue(encode(&Envelope{
		Type:  TypeWelcome,
		Self:  c.ID,
		Role:  c.Role,
		Room:  room.Code,
		Peers: existing,
	}))

	// Announce the newcomer to everyone else.
	room.broadcast(c.ID, encode(&Envelope{
		Type: TypePeerJoin,
		From: c.ID,
		Name: c.Name,
		Role: c.Role,
	}))

	// Replay the current whiteboard (if any) so the newcomer sees it.
	if snap := room.wbSnapshot(); snap != nil {
		c.enqueue(encode(&Envelope{Type: TypeWBSnapshot, Payload: snap}))
	}

	h.log.Info("client joined", "room", room.Code, "client", c.ID, "name", c.Name, "role", c.Role, "size", room.count())

	go c.writePump()
	go c.readPump(h)
	return c
}

func (c *Client) readPump(h *Hub) {
	defer func() {
		c.room.remove(c.ID)
		c.room.broadcast(c.ID, encode(&Envelope{Type: TypePeerLeave, From: c.ID}))
		h.log.Info("client left", "room", c.room.Code, "client", c.ID, "name", c.Name, "size", c.room.count())
		h.dropIfEmpty(c.room.Code)
		c.conn.Close()
	}()

	c.conn.SetReadLimit(maxMessageSize)
	_ = c.conn.SetReadDeadline(time.Now().Add(pongWait))
	c.conn.SetPongHandler(func(string) error {
		return c.conn.SetReadDeadline(time.Now().Add(pongWait))
	})

	for {
		_, raw, err := c.conn.ReadMessage()
		if err != nil {
			return
		}

		var env Envelope
		if err := json.Unmarshal(raw, &env); err != nil {
			continue
		}

		// The server is the source of truth for identity.
		env.From = c.ID
		env.Name = c.Name
		env.Role = c.Role

		switch env.Type {
		case TypeOffer, TypeAnswer, TypeICE:
			if env.To != "" {
				c.room.sendTo(env.To, encode(&env))
			}
		case TypeState:
			c.setState(env.Payload)
			c.room.broadcast(c.ID, encode(&env))
		case TypeChat, TypeReaction, TypeCaption:
			c.room.broadcast(c.ID, encode(&env))
		case TypeWBCursor, TypeWBViewport:
			c.room.broadcast(c.ID, encode(&env)) // ephemeral (pointer / follow-view), not stored
		case TypeWBOpen:
			c.room.setWBActive(true)
			c.room.broadcast(c.ID, encode(&env))
		case TypeWBClose:
			c.room.setWBActive(false) // hide for the room; keep the drawing
			c.room.broadcast(c.ID, encode(&env))
		case TypeWBUpdate:
			c.room.applyWBUpdate(env.Payload)
			c.room.broadcast(c.ID, encode(&env))
		case TypeWBClear:
			c.room.clearWB()
			c.room.broadcast(c.ID, encode(&env))
		case TypeWBRequest:
			if snap := c.room.wbSnapshot(); snap != nil {
				c.room.sendTo(c.ID, encode(&Envelope{Type: TypeWBSnapshot, Payload: snap}))
			}
		case TypeAdmin:
			// Host controls are honoured ONLY from verified admins. This is the
			// trust boundary: a regular user faking an "admin" message is dropped.
			if c.Role != "admin" {
				h.log.Warn("dropped admin command from non-admin", "client", c.ID, "email", c.Email)
				break
			}
			if env.To != "" {
				c.room.sendTo(env.To, encode(&env))
			} else {
				c.room.broadcast(c.ID, encode(&env)) // e.g. mute-all
			}
		default:
			// Unknown types are ignored.
		}
	}
}

func (c *Client) writePump() {
	ticker := time.NewTicker(pingPeriod)
	defer func() {
		ticker.Stop()
		c.conn.Close()
	}()

	for {
		select {
		case msg, ok := <-c.send:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if !ok {
				_ = c.conn.WriteMessage(websocket.CloseMessage, []byte{})
				return
			}
			if err := c.conn.WriteMessage(websocket.TextMessage, msg); err != nil {
				return
			}
		case <-ticker.C:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}
