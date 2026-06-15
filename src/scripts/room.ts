// Zmeet in-room client: signaling over WebSocket + a WebRTC mesh using
// "perfect negotiation". Handles media controls, chat, live captions,
// reactions, presence and layout. The Go backend is a pure relay.

type Json = any;

interface Envelope {
  type: string;
  from?: string;
  to?: string;
  name?: string;
  payload?: Json;
  self?: string;
  room?: string;
  peers?: { id: string; name: string; state?: Json }[];
}

interface PeerState {
  mic: boolean;
  cam: boolean;
  hand: boolean;
  screen: boolean;
  speaking: boolean;
}

interface Peer {
  id: string;
  name: string;
  pc: RTCPeerConnection;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  pendingCandidates: RTCIceCandidateInit[];
  tile: HTMLElement;
  state: PeerState;
}

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

// ── room identity ──
const roomCode = decodeURIComponent(location.pathname.replace(/^\/room\/?/, '').replace(/\/+$/, '')) || 'lobby';
const inviteURL = `${location.origin}/room/${roomCode}`;

// ── element refs ──
const lobby = $('lobby')!;
const call = $('call')!;
const preview = $<HTMLVideoElement>('preview')!;
const previewAvatar = $('preview-avatar')!;
const grid = $('grid')!;
const strip = $('strip')!;
const reactionLayer = $('reaction-layer')!;

// ── state ──
let ws: WebSocket | null = null;
let selfId = '';
let selfName = '';
let localStream: MediaStream | null = null;
let screenStream: MediaStream | null = null;
const peers = new Map<string, Peer>();
const selfState: PeerState = { mic: true, cam: true, hand: false, screen: false, speaking: false };
let pinnedId: string | null = null;
let captionsOn = false;
let unread = 0;
let startTime = 0;

// ════════════════════════ helpers ════════════════════════
function avatarColor(name: string): string {
  const palettes = [
    'linear-gradient(135deg,#7928ca,#ff0080)',
    'linear-gradient(135deg,#007cf0,#00dfd8)',
    'linear-gradient(135deg,#ff4d4d,#f9cb28)',
    'linear-gradient(135deg,#00dfd8,#007cf0)',
    'linear-gradient(135deg,#ff0080,#7928ca)',
    'linear-gradient(135deg,#f9cb28,#ff4d4d)',
  ];
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return palettes[h % palettes.length];
}
const initial = (name: string) => (name.trim()[0] || 'Z').toUpperCase();

function toast(msg: string) {
  const host = $('toasts')!;
  const el = document.createElement('div');
  el.className = 'glass-night rounded-lg px-3.5 py-2.5 text-sm text-night-ink shadow-e5';
  el.style.animation = 'float-up .3s ease';
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .3s, transform .3s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    setTimeout(() => el.remove(), 300);
  }, 2600);
}

const ICONS: Record<string, string> = {
  micOff: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><path d="M9 9v2a3 3 0 0 0 5.12 2.12M15 9.34V5a3 3 0 0 0-5.94-.6"/><path d="M19 10v1a7 7 0 0 1-.11 1.23M5 10v1a7 7 0 0 0 11 5.7"/><line x1="12" y1="18" x2="12" y2="22"/></svg>',
  hand: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>',
  wave: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h2M6 8v8M10 4v16M14 8v8M18 6v12M22 12h0"/></svg>',
  pin: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z"/></svg>',
};

// ════════════════════════ tiles ════════════════════════
function createTile(id: string, name: string, local: boolean): HTMLElement {
  const tile = document.createElement('div');
  tile.className = 'tile' + (local ? ' is-local' : '');
  tile.id = `tile-${id}`;
  tile.innerHTML = `
    <video id="v-${id}" autoplay playsinline ${local ? 'muted' : ''}></video>
    <div class="tile-avatar" data-avatar><span style="background:${avatarColor(name)}">${initial(name)}</span></div>
    <div class="tile-name"><span data-mic class="hidden text-danger"></span><span data-wave class="hidden text-mint"></span><span data-name>${escapeHtml(name)}${local ? ' (you)' : ''}</span></div>
    <div class="tile-badge hidden" data-hand>${ICONS.hand}</div>
    <button class="tile-pin absolute right-2 top-2 grid h-8 w-8 place-items-center rounded-full bg-night/55 text-white opacity-0 backdrop-blur transition-opacity hover:bg-night/75" data-pin aria-label="Pin">${ICONS.pin}</button>
  `;
  tile.addEventListener('mouseenter', () => (tile.querySelector<HTMLElement>('[data-pin]')!.style.opacity = '1'));
  tile.addEventListener('mouseleave', () => {
    if (tile.id !== `tile-${pinnedId}`) tile.querySelector<HTMLElement>('[data-pin]')!.style.opacity = '0';
  });
  tile.querySelector('[data-pin]')!.addEventListener('click', (e) => {
    e.stopPropagation();
    pinnedId = pinnedId === id ? null : id;
    applyLayout();
  });
  return tile;
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}

function setTileStream(id: string, stream: MediaStream) {
  const v = $(`v-${id}`) as HTMLVideoElement | null;
  if (v && v.srcObject !== stream) v.srcObject = stream;
}

function renderTileState(id: string, st: PeerState, hasVideo: boolean) {
  const tile = $(`tile-${id}`);
  if (!tile) return;
  const camOn = st.cam && hasVideo;
  tile.querySelector<HTMLElement>('[data-avatar]')!.classList.toggle('hidden', camOn);
  (tile.querySelector('video') as HTMLElement).style.visibility = camOn ? 'visible' : 'hidden';

  const micEl = tile.querySelector<HTMLElement>('[data-mic]')!;
  micEl.classList.toggle('hidden', st.mic);
  if (!st.mic) micEl.innerHTML = ICONS.micOff;

  const waveEl = tile.querySelector<HTMLElement>('[data-wave]')!;
  waveEl.classList.toggle('hidden', !(st.speaking && st.mic));
  if (st.speaking && st.mic) waveEl.innerHTML = ICONS.wave;

  tile.querySelector<HTMLElement>('[data-hand]')!.classList.toggle('hidden', !st.hand);
  tile.classList.toggle('is-speaking', st.speaking && st.mic);
}

// Pick a columns×rows grid that fits everyone and roughly matches the viewport
// orientation. Tiles fill their cells, so nothing can overflow the screen.
function computeGrid(n: number): { cols: number; rows: number } {
  const portrait = window.innerWidth < 640 || window.innerHeight >= window.innerWidth;
  if (n <= 1) return { cols: 1, rows: 1 };
  if (portrait) {
    if (n === 2) return { cols: 1, rows: 2 };
    if (n <= 4) return { cols: 2, rows: 2 };
    if (n <= 6) return { cols: 2, rows: 3 };
    return { cols: 2, rows: Math.ceil(n / 2) };
  }
  if (n === 2) return { cols: 2, rows: 1 };
  if (n <= 4) return { cols: 2, rows: 2 };
  if (n <= 6) return { cols: 3, rows: 2 };
  if (n <= 9) return { cols: 3, rows: 3 };
  if (n <= 12) return { cols: 4, rows: 3 };
  return { cols: 4, rows: Math.ceil(n / 4) };
}

function allTiles(): HTMLElement[] {
  return [...grid.children, ...strip.children].filter((el) =>
    (el as HTMLElement).classList.contains('tile')
  ) as HTMLElement[];
}

function applyLayout() {
  const tiles = allTiles();
  const pinned = pinnedId ? $(`tile-${pinnedId}`) : null;

  if (pinned) {
    // Spotlight: pinned fills the grid (1×1); the rest become a filmstrip.
    grid.style.gridTemplateColumns = '1fr';
    grid.style.gridTemplateRows = '1fr';
    pinned.classList.remove('tile-strip');
    if (pinned.parentElement !== grid) grid.appendChild(pinned);
    tiles.forEach((t) => {
      if (t === pinned) return;
      t.classList.add('tile-strip');
      if (t.parentElement !== strip) strip.appendChild(t);
    });
    strip.classList.remove('hidden');
    strip.classList.add('flex');
  } else {
    // Grid: every tile back into the grid, filling computed cells.
    strip.classList.add('hidden');
    strip.classList.remove('flex');
    tiles.forEach((t) => {
      t.classList.remove('tile-strip');
      if (t.parentElement !== grid) grid.appendChild(t);
    });
    const { cols, rows } = computeGrid(tiles.length);
    grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  }

  // Keep the pinned tile's pin affordance visible; others follow hover.
  allTiles().forEach((t) => {
    const btn = t.querySelector<HTMLElement>('[data-pin]');
    if (btn) btn.style.opacity = pinned && t === pinned ? '1' : '';
  });
}

// Re-flow when the viewport changes (orientation, window resize, panel open).
let resizeRaf = 0;
window.addEventListener('resize', () => {
  cancelAnimationFrame(resizeRaf);
  resizeRaf = requestAnimationFrame(applyLayout);
});

// ════════════════════════ media ════════════════════════
async function getLocalMedia(): Promise<MediaStream | null> {
  const camId = ($('sel-cam') as HTMLSelectElement | null)?.value;
  const micId = ($('sel-mic') as HTMLSelectElement | null)?.value;
  const constraints: MediaStreamConstraints = {
    audio: micId ? { deviceId: { exact: micId } } : true,
    video: camId ? { deviceId: { exact: camId }, width: 1280, height: 720 } : { width: 1280, height: 720 },
  };
  try {
    return await navigator.mediaDevices.getUserMedia(constraints);
  } catch {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      return null;
    }
  }
}

async function populateDevices() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const fill = (sel: HTMLSelectElement | null, kind: string, label: string) => {
      if (!sel) return;
      const cur = sel.value;
      sel.innerHTML = '';
      devices.filter((d) => d.kind === kind).forEach((d, i) => {
        const o = document.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || `${label} ${i + 1}`;
        sel.appendChild(o);
      });
      if (cur) sel.value = cur;
    };
    fill($('sel-cam') as HTMLSelectElement, 'videoinput', 'Camera');
    fill($('sel-mic') as HTMLSelectElement, 'audioinput', 'Microphone');
  } catch {}
}

function applyTrackState() {
  localStream?.getAudioTracks().forEach((t) => (t.enabled = selfState.mic));
  localStream?.getVideoTracks().forEach((t) => (t.enabled = selfState.cam));
}

// ════════════════════════ speaking detection ════════════════════════
function startSpeakingDetection() {
  if (!localStream?.getAudioTracks().length) return;
  const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
  const src = ctx.createMediaStreamSource(localStream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  src.connect(analyser);
  const data = new Uint8Array(analyser.frequencyBinCount);
  let last = false;
  const tick = () => {
    analyser.getByteFrequencyData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i];
    const speaking = selfState.mic && sum / data.length > 12;
    if (speaking !== last) {
      last = speaking;
      selfState.speaking = speaking;
      renderTileState(selfId, selfState, !!localStream?.getVideoTracks().length);
      broadcastState();
    }
    requestAnimationFrame(tick);
  };
  tick();
}

// ════════════════════════ signaling ════════════════════════
function send(env: Envelope) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(env));
}

function broadcastState() {
  send({ type: 'state', payload: { ...selfState } });
}

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const url = `${proto}://${location.host}/ws?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(selfName)}`;
  ws = new WebSocket(url);
  ws.onmessage = (e) => handleMessage(JSON.parse(e.data) as Envelope);
  ws.onclose = () => toast('Disconnected — reconnecting…') || setTimeout(() => { if (call.classList.contains('hidden') === false) reconnect(); }, 1500);
  ws.onerror = () => {};
}

let reconnecting = false;
function reconnect() {
  if (reconnecting) return;
  reconnecting = true;
  peers.forEach((p) => { p.pc.close(); p.tile.remove(); });
  peers.clear();
  connect();
  setTimeout(() => (reconnecting = false), 3000);
}

function handleMessage(msg: Envelope) {
  switch (msg.type) {
    case 'welcome':
      selfId = msg.self || selfId;
      relabelSelf();
      (msg.peers || []).forEach((p) => { if (p.id !== selfId) ensurePeer(p.id, p.name, p.state); });
      updatePeopleCount();
      break;
    case 'peer-join':
      if (msg.from && msg.from !== selfId) {
        ensurePeer(msg.from, msg.name || 'Guest');
        toast(`${msg.name || 'Someone'} joined`);
      }
      break;
    case 'peer-leave':
      if (msg.from) removePeer(msg.from);
      break;
    case 'offer':
    case 'answer':
    case 'ice':
      if (msg.from) handleNegotiation(msg);
      break;
    case 'chat':
      if (msg.from !== selfId) addChat(msg.name || 'Guest', String(msg.payload?.text ?? ''), false);
      break;
    case 'reaction':
      spawnReaction(String(msg.payload?.emoji ?? '✨'));
      break;
    case 'caption':
      if (msg.from !== selfId) showCaption(msg.name || 'Guest', String(msg.payload?.text ?? ''));
      break;
    case 'state':
      updatePeerState(msg.from!, msg.payload as PeerState, msg.name);
      break;
  }
}

// ════════════════════════ WebRTC mesh ════════════════════════
function ensurePeer(id: string, name: string, state?: Json): Peer {
  let peer = peers.get(id);
  if (peer) return peer;

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const tile = createTile(id, name, false);
  grid.appendChild(tile);

  peer = {
    id, name, pc,
    polite: selfId < id, // smaller id = polite; deterministic, glare-free
    makingOffer: false,
    ignoreOffer: false,
    pendingCandidates: [],
    tile,
    state: { mic: true, cam: true, hand: false, screen: false, speaking: false, ...(state || {}) },
  };
  peers.set(id, peer);

  // publish our local tracks
  localStream?.getTracks().forEach((t) => pc.addTrack(t, localStream!));

  const remoteStream = new MediaStream();
  setTileStream(id, remoteStream);
  pc.ontrack = ({ track, streams }) => {
    const stream = streams[0] || remoteStream;
    if (!streams[0]) remoteStream.addTrack(track);
    setTileStream(id, stream);
    track.onunmute = () => renderTileState(id, peer!.state, stream.getVideoTracks().length > 0);
    renderTileState(id, peer!.state, stream.getVideoTracks().length > 0);
  };

  pc.onicecandidate = ({ candidate }) => { if (candidate) send({ type: 'ice', to: id, payload: candidate.toJSON() }); };

  pc.onnegotiationneeded = async () => {
    try {
      peer!.makingOffer = true;
      await pc.setLocalDescription();
      send({ type: 'offer', to: id, payload: pc.localDescription });
    } catch {} finally {
      peer!.makingOffer = false;
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') pc.restartIce();
  };

  renderTileState(id, peer.state, false);
  applyLayout();
  updatePeopleCount();
  return peer;
}

async function handleNegotiation(msg: Envelope) {
  const peer = peers.get(msg.from!) || ensurePeer(msg.from!, msg.name || 'Guest');
  const pc = peer.pc;

  try {
    if (msg.type === 'ice') {
      const cand = msg.payload as RTCIceCandidateInit;
      if (pc.remoteDescription) {
        await pc.addIceCandidate(cand).catch(() => {});
      } else {
        peer.pendingCandidates.push(cand);
      }
      return;
    }

    const desc = msg.payload as RTCSessionDescriptionInit;
    const collision = desc.type === 'offer' && (peer.makingOffer || pc.signalingState !== 'stable');
    peer.ignoreOffer = !peer.polite && collision;
    if (peer.ignoreOffer) return;

    await pc.setRemoteDescription(desc);
    // flush any ICE that arrived early
    for (const c of peer.pendingCandidates.splice(0)) await pc.addIceCandidate(c).catch(() => {});

    if (desc.type === 'offer') {
      await pc.setLocalDescription();
      send({ type: 'answer', to: peer.id, payload: pc.localDescription });
    }
  } catch (err) {
    console.warn('negotiation error', err);
  }
}

function removePeer(id: string) {
  const peer = peers.get(id);
  if (!peer) return;
  peer.pc.close();
  peer.tile.remove();
  peers.delete(id);
  if (pinnedId === id) pinnedId = null;
  applyLayout();
  updatePeopleCount();
  toast(`${peer.name} left`);
}

function updatePeerState(id: string, st: PeerState, name?: string) {
  const peer = peers.get(id);
  if (!peer) return;
  const wasHand = peer.state.hand;
  peer.state = { ...peer.state, ...st };
  if (name) peer.name = name;
  const hasVideo = (($(`v-${id}`) as HTMLVideoElement | null)?.srcObject as MediaStream | null)?.getVideoTracks().length ?? 0;
  renderTileState(id, peer.state, hasVideo > 0);
  if (!wasHand && peer.state.hand) toast(`✋ ${peer.name} raised their hand`);
  renderPeople();
}

// ════════════════════════ chat ════════════════════════
function addChat(name: string, text: string, mine: boolean) {
  if (!text.trim()) return;
  const list = $('chat-list')!;
  const row = document.createElement('div');
  row.className = mine ? 'flex flex-col items-end' : 'flex flex-col items-start';
  row.innerHTML = `
    <span class="px-1 text-xs text-night-mute">${escapeHtml(mine ? 'You' : name)}</span>
    <span class="mt-1 max-w-[85%] break-words rounded-2xl px-3 py-2 text-sm ${mine ? 'bg-iris/30 text-night-ink' : 'bg-surface-2 text-night-ink'}">${escapeHtml(text)}</span>`;
  list.appendChild(row);
  list.scrollTop = list.scrollHeight;
  if (!mine && (panelClosed() || currentTab !== 'chat')) {
    unread++;
    markChatUnread();
  }
}

function markChatUnread() {
  const btn = $('btn-chat')!;
  let dot = btn.querySelector<HTMLElement>('.unread-dot');
  if (unread > 0) {
    if (!dot) {
      dot = document.createElement('span');
      dot.className = 'unread-dot absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-magenta';
      btn.style.position = 'relative';
      btn.appendChild(dot);
    }
  } else dot?.remove();
}

// ════════════════════════ captions ════════════════════════
let captionTimer: number | undefined;
function showCaption(name: string, text: string) {
  const bar = $('caption-bar')!;
  bar.classList.remove('hidden');
  $('caption-name')!.textContent = name + ': ';
  $('caption-text')!.textContent = text;
  clearTimeout(captionTimer);
  captionTimer = window.setTimeout(() => bar.classList.add('hidden'), 4000);
}

let recognition: any = null;
function toggleCaptions() {
  const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
  if (!SR) { toast('Live captions need a Chromium browser'); return; }
  captionsOn = !captionsOn;
  $('btn-captions')!.classList.toggle('is-active', captionsOn);
  if (captionsOn) {
    recognition = new SR();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = navigator.language || 'en-US';
    recognition.onresult = (e: any) => {
      let text = '';
      for (let i = e.resultIndex; i < e.results.length; i++) text += e.results[i][0].transcript;
      text = text.trim();
      if (!text) return;
      showCaption('You', text);
      send({ type: 'caption', payload: { text } });
    };
    recognition.onend = () => { if (captionsOn) try { recognition.start(); } catch {} };
    try { recognition.start(); } catch {}
  } else {
    recognition?.stop();
    recognition = null;
    $('caption-bar')!.classList.add('hidden');
  }
}

// ════════════════════════ reactions ════════════════════════
function spawnReaction(emoji: string) {
  const el = document.createElement('div');
  el.className = 'reaction';
  el.textContent = emoji;
  el.style.left = `${10 + Math.random() * 80}%`;
  reactionLayer.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

// ════════════════════════ people panel ════════════════════════
let currentTab: 'chat' | 'people' = 'chat';
const panelClosed = () => $('panel')!.classList.contains('hidden');

function updatePeopleCount() {
  const n = peers.size + 1;
  $('people-count')!.textContent = String(n);
  renderPeople();
}

function renderPeople() {
  const list = $('people-list');
  if (!list) return;
  const everyone = [{ id: selfId, name: `${selfName} (you)`, state: selfState }, ...Array.from(peers.values()).map((p) => ({ id: p.id, name: p.name, state: p.state }))];
  list.innerHTML = everyone.map((p) => `
    <li class="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-surface-2">
      <span class="grid h-8 w-8 shrink-0 place-items-center rounded-full text-sm font-semibold text-white" style="background:${avatarColor(p.name)}">${initial(p.name)}</span>
      <span class="min-w-0 flex-1 truncate text-sm text-night-ink">${escapeHtml(p.name)}</span>
      ${p.state?.hand ? '<span class="text-warning">✋</span>' : ''}
      <span class="${p.state?.mic ? 'text-night-mute' : 'text-danger'}">${p.state?.mic ? ICONS.wave.replace('13', '15') : ICONS.micOff.replace('13', '15')}</span>
    </li>`).join('');
}

// ════════════════════════ controls ════════════════════════
function toggleMic() {
  selfState.mic = !selfState.mic;
  applyTrackState();
  paintToggle('btn-mic', !selfState.mic, true);
  renderTileState(selfId, selfState, !!localStream?.getVideoTracks().length);
  broadcastState();
  renderPeople();
}

function toggleCam() {
  selfState.cam = !selfState.cam;
  applyTrackState();
  paintToggle('btn-cam', !selfState.cam, true);
  renderTileState(selfId, selfState, !!localStream?.getVideoTracks().length);
  broadcastState();
}

// off=true → danger styling + show the "off" icon
function paintToggle(btnId: string, off: boolean, swapIcon: boolean) {
  const btn = $(btnId);
  if (!btn) return;
  btn.classList.toggle('is-off', off);
  if (swapIcon) {
    btn.querySelector<HTMLElement>('[data-icon="on"]')?.classList.toggle('hidden', off);
    btn.querySelector<HTMLElement>('[data-icon="off"]')?.classList.toggle('hidden', !off);
  }
}

async function toggleScreen() {
  if (!selfState.screen) {
    try {
      screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    } catch { return; }
    const screenTrack = screenStream.getVideoTracks()[0];
    replaceVideoTrack(screenTrack);
    preview.srcObject = screenStream;
    setTileStream(selfId, screenStream);
    selfState.screen = true;
    $('btn-screen')!.classList.add('is-active');
    broadcastState();
    screenTrack.onended = () => stopScreen();
  } else {
    stopScreen();
  }
}

function stopScreen() {
  screenStream?.getTracks().forEach((t) => t.stop());
  screenStream = null;
  const camTrack = localStream?.getVideoTracks()[0];
  if (camTrack) replaceVideoTrack(camTrack);
  if (localStream) setTileStream(selfId, localStream);
  selfState.screen = false;
  $('btn-screen')!.classList.remove('is-active');
  broadcastState();
}

function replaceVideoTrack(track: MediaStreamTrack) {
  peers.forEach((p) => {
    const sender = p.pc.getSenders().find((s) => s.track?.kind === 'video');
    if (sender) sender.replaceTrack(track).catch(() => {});
  });
}

function toggleHand() {
  selfState.hand = !selfState.hand;
  $('btn-hand')!.classList.toggle('is-active', selfState.hand);
  renderTileState(selfId, selfState, !!localStream?.getVideoTracks().length);
  broadcastState();
  renderPeople();
}

function openPanel(tab: 'chat' | 'people') {
  const panel = $('panel')!;
  if (!panelClosed() && currentTab === tab) {
    panel.classList.add('hidden');
    $('btn-chat')!.classList.remove('is-active');
    $('btn-people')!.classList.remove('is-active');
    return;
  }
  panel.classList.remove('hidden');
  panel.classList.add('flex');
  setTab(tab);
}

function setTab(tab: 'chat' | 'people') {
  currentTab = tab;
  $('view-chat')!.classList.toggle('hidden', tab !== 'chat');
  $('view-people')!.classList.toggle('hidden', tab !== 'people');
  $('tab-chat')!.classList.toggle('is-active', tab === 'chat');
  $('tab-people')!.classList.toggle('is-active', tab === 'people');
  $('btn-chat')!.classList.toggle('is-active', tab === 'chat');
  $('btn-people')!.classList.toggle('is-active', tab === 'people');
  if (tab === 'chat') { unread = 0; markChatUnread(); }
  if (tab === 'people') renderPeople();
}

function relabelSelf() {
  const tile = $(`tile-self`);
  if (tile) tile.id = `tile-${selfId}`;
  const v = $('v-self');
  if (v) v.id = `v-${selfId}`;
}

// ════════════════════════ lobby + join ════════════════════════
async function initLobby() {
  $('lobby-code')!.textContent = roomCode;
  $('room-code')!.textContent = `zmeet.in/${roomCode}`;
  selfName = localStorage.getItem('zmeet-name') || '';
  ($('name-input') as HTMLInputElement).value = selfName;

  localStream = await getLocalMedia();
  if (localStream) {
    preview.srcObject = localStream;
    await populateDevices();
    if (!localStream.getVideoTracks().length) { selfState.cam = false; previewToggleCam(); }
  } else {
    selfState.cam = false; selfState.mic = false;
    previewAvatar.classList.remove('hidden');
    const err = $('lobby-error')!;
    err.classList.remove('hidden');
    err.textContent = 'No camera/mic access — you can still join to watch and chat.';
    paintToggle('lobby-mic', true, true);
    paintToggle('lobby-cam', true, true);
  }
  applyTrackState();

  $('lobby-mic')!.addEventListener('click', () => { selfState.mic = !selfState.mic; applyTrackState(); paintToggle('lobby-mic', !selfState.mic, true); });
  $('lobby-cam')!.addEventListener('click', previewToggleCam);
  ($('sel-cam') as HTMLSelectElement).addEventListener('change', restartPreview);
  ($('sel-mic') as HTMLSelectElement).addEventListener('change', restartPreview);
  $('btn-join')!.addEventListener('click', join);
  ($('name-input') as HTMLInputElement).addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter') join(); });
  $('btn-copy-lobby')!.addEventListener('click', copyLink);
}

function previewToggleCam() {
  selfState.cam = !selfState.cam;
  applyTrackState();
  paintToggle('lobby-cam', !selfState.cam, true);
  previewAvatar.classList.toggle('hidden', selfState.cam && !!localStream?.getVideoTracks().length);
  preview.style.visibility = selfState.cam ? 'visible' : 'hidden';
}

async function restartPreview() {
  localStream?.getTracks().forEach((t) => t.stop());
  localStream = await getLocalMedia();
  if (localStream) { preview.srcObject = localStream; applyTrackState(); }
}

async function copyLink() {
  try { await navigator.clipboard.writeText(inviteURL); toast('Invite link copied'); }
  catch { toast(inviteURL); }
}

async function join() {
  const nameInput = $('name-input') as HTMLInputElement;
  selfName = (nameInput.value.trim() || 'Guest').slice(0, 48);
  localStorage.setItem('zmeet-name', selfName);

  // build self tile
  const selfTile = createTile('self', selfName, true);
  selfTile.id = 'tile-self';
  (selfTile.querySelector('video') as HTMLElement).id = 'v-self';
  grid.appendChild(selfTile);
  if (localStream) setTileStream('self', localStream);

  lobby.classList.add('hidden');
  call.classList.remove('hidden');
  call.classList.add('flex');

  // initial self render
  selfId = 'self';
  renderTileState('self', selfState, !!localStream?.getVideoTracks().length);
  paintToggle('btn-mic', !selfState.mic, true);
  paintToggle('btn-cam', !selfState.cam, true);
  applyLayout();
  updatePeopleCount();

  startTime = Date.now();
  startTimer();
  startSpeakingDetection();
  bindCallControls();
  connect();
}

function startTimer() {
  const el = $('timer')!;
  setInterval(() => {
    const s = Math.floor((Date.now() - startTime) / 1000);
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    const hh = Math.floor(s / 3600);
    el.textContent = hh > 0 ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
  }, 1000);
}

function bindCallControls() {
  $('btn-mic')!.addEventListener('click', toggleMic);
  $('btn-cam')!.addEventListener('click', toggleCam);
  $('btn-screen')!.addEventListener('click', toggleScreen);
  $('btn-hand')!.addEventListener('click', toggleHand);
  $('btn-captions')!.addEventListener('click', toggleCaptions);
  $('btn-chat')!.addEventListener('click', () => openPanel('chat'));
  $('btn-people')!.addEventListener('click', () => openPanel('people'));
  $('btn-copy')!.addEventListener('click', copyLink);
  $('btn-panel-close')!.addEventListener('click', () => { $('panel')!.classList.add('hidden'); $('btn-chat')!.classList.remove('is-active'); $('btn-people')!.classList.remove('is-active'); });
  $('tab-chat')!.addEventListener('click', () => setTab('chat'));
  $('tab-people')!.addEventListener('click', () => setTab('people'));
  $('btn-layout')!.addEventListener('click', () => { pinnedId = null; applyLayout(); toast('Grid view'); });

  $('btn-react')!.addEventListener('click', () => {
    const tray = $('react-tray')!;
    tray.classList.toggle('hidden');
  });
  document.querySelectorAll<HTMLElement>('.react-btn').forEach((b) =>
    b.addEventListener('click', () => {
      const emoji = b.dataset.emoji || '✨';
      spawnReaction(emoji);
      send({ type: 'reaction', payload: { emoji } });
      $('react-tray')!.classList.add('hidden');
    })
  );

  $('chat-form')!.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('chat-input') as HTMLInputElement;
    const text = input.value.trim();
    if (!text) return;
    addChat('You', text, true);
    send({ type: 'chat', payload: { text } });
    input.value = '';
  });

  $('btn-leave')!.addEventListener('click', leave);
  window.addEventListener('beforeunload', () => { ws?.close(); });

  // keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
    if (e.key === 'd') toggleMic();
    if (e.key === 'e') toggleCam();
    if (e.key === 'c') openPanel('chat');
  });
}

function leave() {
  peers.forEach((p) => p.pc.close());
  localStream?.getTracks().forEach((t) => t.stop());
  screenStream?.getTracks().forEach((t) => t.stop());
  ws?.close();
  location.href = '/';
}

// ════════════════════════ boot ════════════════════════
initLobby();
