package signal

import "encoding/json"

// Message types exchanged over the signaling websocket.
const (
	// Server -> client
	TypeWelcome   = "welcome"   // your id + the peers already in the room
	TypePeerJoin  = "peer-join" // a new peer arrived
	TypePeerLeave = "peer-leave"

	// Peer-to-peer WebRTC negotiation (relayed verbatim, targeted via "to")
	TypeOffer = "offer"
	TypeAnswer = "answer"
	TypeICE    = "ice"

	// Room-wide events (broadcast to everyone but the sender)
	TypeChat     = "chat"
	TypeReaction = "reaction"
	TypeCaption  = "caption"
	TypeState    = "state" // presence: mic/cam/screen/hand/speaking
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
	State json.RawMessage `json:"state,omitempty"`
}

func encode(e *Envelope) []byte {
	b, _ := json.Marshal(e)
	return b
}
