package signal

import "encoding/json"

// Message types exchanged over the signaling websocket.
const (
	// Server -> client
	TypeWelcome   = "welcome"   // your id + the peers already in the room
	TypePeerJoin  = "peer-join" // a new peer arrived
	TypePeerLeave = "peer-leave"

	// Peer-to-peer WebRTC negotiation (relayed verbatim, targeted via "to")
	TypeOffer  = "offer"
	TypeAnswer = "answer"
	TypeICE    = "ice"

	// Room-wide events (broadcast to everyone but the sender)
	TypeChat     = "chat"
	TypeReaction = "reaction"
	TypeCaption  = "caption"
	TypeState    = "state" // presence: mic/cam/screen/hand/speaking

	// Host control — relayed ONLY when the sender is a verified admin.
	TypeAdmin = "admin"

	// Collaborative whiteboard (room-wide). The board's elements/files are held
	// in memory for the room's lifetime and replayed to anyone who joins.
	TypeWBOpen     = "wb-open"     // someone opened/activated the board
	TypeWBClose    = "wb-close"    // board hidden for the room (state retained)
	TypeWBUpdate   = "wb-update"   // changed elements (+ files) — broadcast + stored
	TypeWBCursor   = "wb-cursor"   // a collaborator's pointer (ephemeral)
	TypeWBClear    = "wb-clear"    // wipe the board
	TypeWBRequest  = "wb-request"  // client asks the server for the full board
	TypeWBSnapshot = "wb-snapshot" // server -> joiner: the full current board
	TypeWBViewport = "wb-viewport" // leader's scroll/zoom for "follow my view" (ephemeral)
)

// Envelope is the wire format for every signaling message.
//
// `To` targets a single peer (used for offer/answer/ice). When empty, the
// message is broadcast to every other peer in the room. The server always
// stamps `From` with the sender's id before relaying, so clients cannot spoof.
type Envelope struct {
	Type    string          `json:"type"`
	From    string          `json:"from,omitempty"`
	To      string          `json:"to,omitempty"`
	Name    string          `json:"name,omitempty"`
	Role    string          `json:"role,omitempty"` // sender/self/joiner role (admin|user)
	Payload json.RawMessage `json:"payload,omitempty"`

	// Populated by the server on `welcome`.
	Self  string     `json:"self,omitempty"`
	Room  string     `json:"room,omitempty"`
	Peers []PeerInfo `json:"peers,omitempty"`
}

// PeerInfo is the snapshot of a peer included in welcome / peer-join.
type PeerInfo struct {
	ID    string          `json:"id"`
	Name  string          `json:"name"`
	Role  string          `json:"role,omitempty"`
	State json.RawMessage `json:"state,omitempty"`
}

func encode(e *Envelope) []byte {
	b, _ := json.Marshal(e)
	return b
}
