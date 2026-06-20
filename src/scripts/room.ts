// Zmeet in-room client: signaling over WebSocket + a WebRTC mesh using
// "perfect negotiation". Handles media controls, chat, live captions,
// reactions, presence and layout. The Go backend is a pure relay.

import { api, wsURL } from '../lib/api';
import type { WhiteboardApi } from './whiteboard';

type Json = any;

interface Envelope {
  type: string;
  from?: string;
  to?: string;
  name?: string;
  role?: string;
  payload?: Json;
  self?: string;
  room?: string;
  peers?: { id: string; name: string; role?: string; state?: Json }[];
}

interface PeerState {
  mic: boolean;
  cam: boolean;
  hand: boolean;
  screen: boolean;
  speaking: boolean;
  screenStreamId?: string; // id of the screen-share MediaStream, so peers can route it
  photo?: string;          // profile photo URL (when signed in with Google)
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
  videoSender: RTCRtpSender | null;       // outgoing camera track
  screenSender: RTCRtpSender | null;      // outgoing screen video track (when we present)
  screenAudioSender: RTCRtpSender | null; // outgoing screen/tab audio track
  cameraStreamId: string | null;          // id of this peer's incoming camera stream
  role: string;                      // "admin" | "user"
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
const stage = $('stage')!;
const reactionLayer = $('reaction-layer')!;

// ── state ──
let ws: WebSocket | null = null;
let selfId = '';
let selfName = '';
let selfPhoto = ''; // Google profile photo when signed in
let selfRole = 'user'; // "admin" | "user" — assigned by the server
const lockedControls = new Set<string>(); // dock buttons an admin has locked for us
const adminLocks = new Map<string, Set<string>>(); // admin-side: per-peer locks we've set
let localStream: MediaStream | null = null;
let screenStream: MediaStream | null = null;
// Selected device ids ('' = system default). Shared by the lobby + in-call pickers.
let selectedMicId = '';
let selectedCamId = '';
let selectedSpeakerId = ''; // output device (applied via HTMLMediaElement.setSinkId)
const peers = new Map<string, Peer>();
const selfState: PeerState = { mic: true, cam: true, hand: false, screen: false, speaking: false };
let pinnedId: string | null = null;
let gridOverride = false; // user forced grid view while someone is presenting
let captionsOn = false;
// Collaborative whiteboard
let wbActive = false;                       // board open for the room
let wbApi: WhiteboardApi | null = null;     // lazy-loaded Excalidraw instance
let wbLoading: Promise<WhiteboardApi | null> | null = null;
let wbMode: 'edit' | 'view' | 'block' | 'follow' = 'edit'; // our own permission (admin-set)
let wbFollowLeader: string | null = null; // when following, the admin whose view we mirror
const adminCanvas = new Map<string, 'view' | 'block' | 'follow'>(); // admin-side: per-peer canvas mode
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
const hasVideoTracks = (s: MediaStream | null | undefined) => !!s && s.getVideoTracks().length > 0;

// Paint an avatar element: a profile photo if available, else a coloured initial.
function paintAvatar(span: HTMLElement | null, name: string, photo?: string) {
  if (!span) return;
  if (photo) {
    span.style.background = 'transparent';
    span.innerHTML = `<img src="${photo}" alt="" referrerpolicy="no-referrer" class="h-full w-full rounded-full object-cover" />`;
  } else {
    span.style.background = avatarColor(name);
    span.textContent = initial(name);
  }
}

function setTileAvatar(id: string, name: string, photo?: string) {
  paintAvatar($(`tile-${id}`)?.querySelector<HTMLElement>('[data-ava]') ?? null, name, photo);
}

function setTileRole(id: string, role: string) {
  $(`tile-${id}`)?.querySelector<HTMLElement>('[data-host]')?.classList.toggle('hidden', role !== 'admin');
}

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

// Surface any uncaught JS error as a toast so issues are visible without devtools.
window.addEventListener('error', (e) => {
  try { toast('⚠ ' + (e.message || 'script error')); } catch {}
});
window.addEventListener('unhandledrejection', (e) => {
  try { toast('⚠ ' + ((e as PromiseRejectionEvent).reason?.message || 'promise error')); } catch {}
});

const ICONS: Record<string, string> = {
  micOff: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><path d="M9 9v2a3 3 0 0 0 5.12 2.12M15 9.34V5a3 3 0 0 0-5.94-.6"/><path d="M19 10v1a7 7 0 0 1-.11 1.23M5 10v1a7 7 0 0 0 11 5.7"/><line x1="12" y1="18" x2="12" y2="22"/></svg>',
  hand: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>',
  wave: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h2M6 8v8M10 4v16M14 8v8M18 6v12M22 12h0"/></svg>',
  pin: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z"/></svg>',
  expand: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3"/></svg>',
  chat: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/></svg>',
};

// ════════════════════════ tiles ════════════════════════
function createTile(id: string, name: string, local: boolean): HTMLElement {
  const tile = document.createElement('div');
  tile.className = 'tile' + (local ? ' is-local' : '');
  tile.id = `tile-${id}`;
  tile.innerHTML = `
    <video id="v-${id}" autoplay playsinline ${local ? 'muted' : ''}></video>
    <div class="tile-avatar" data-avatar><span data-ava style="background:${avatarColor(name)}">${initial(name)}</span></div>
    <div class="tile-name"><span data-host class="hidden font-medium text-amber">★ </span><span data-mic class="hidden text-danger"></span><span data-wave class="hidden text-mint"></span><span data-name>${escapeHtml(name)}${local ? ' (you)' : ''}</span></div>
    <div class="tile-badge hidden" data-hand>${ICONS.hand}</div>
    <div class="absolute right-2 top-2 flex gap-1.5 opacity-0 transition-opacity" data-ctl>
      <button class="grid h-8 w-8 place-items-center rounded-full bg-night/55 text-white backdrop-blur hover:bg-night/80" data-max aria-label="Maximize">${ICONS.expand}</button>
      <button class="grid h-8 w-8 place-items-center rounded-full bg-night/55 text-white backdrop-blur hover:bg-night/80" data-pin aria-label="Pin to focus">${ICONS.pin}</button>
    </div>
  `;
  const ctl = tile.querySelector<HTMLElement>('[data-ctl]')!;
  tile.addEventListener('mouseenter', () => (ctl.style.opacity = '1'));
  tile.addEventListener('mouseleave', () => {
    if (tile.id !== `tile-${focusId()}`) ctl.style.opacity = '0';
  });
  tile.querySelector('[data-pin]')!.addEventListener('click', (e) => {
    e.stopPropagation();
    pinnedId = pinnedId === id ? null : id;
    gridOverride = false;
    applyLayout();
  });
  tile.querySelector('[data-max]')!.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFullscreen(tile);
  });
  // Click a thumbnail while a spotlight/presentation is active to bring it center
  // — lets you switch between multiple screen shares or spotlight a person.
  tile.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[data-ctl]')) return;
    const f = focusId();
    if (f && `tile-${f}` !== tile.id) {
      pinnedId = id;
      gridOverride = false;
      applyLayout();
    }
  });
  return tile;
}

function toggleFullscreen(el: HTMLElement) {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else el.requestFullscreen?.().catch(() => {});
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}

// Wrap URLs and bare domains (in already-HTML-escaped text) in clickable links.
const LINK_TLDS =
  'com|net|org|io|in|online|dev|app|co|ai|me|xyz|info|tech|live|site|gg|tv|edu|gov|us|uk|so|to|ly|page|cloud|store|space|fun|link';
const LINK_RE = new RegExp(
  `((?:https?:\\/\\/|www\\.)[^\\s<]+|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${LINK_TLDS})(?:\\/[^\\s<]*)?)`,
  'gi'
);
function linkify(escaped: string): string {
  return escaped.replace(LINK_RE, (m) => {
    const trail = m.match(/(&[a-z]+;|[.,!?)\]}'"]+)$/i)?.[0] ?? ''; // keep trailing punctuation out
    const url = trail ? m.slice(0, m.length - trail.length) : m;
    const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    return `<a href="${href}" target="_blank" rel="noopener noreferrer" class="text-[#8ab4f8] underline break-all">${url}</a>${trail}`;
  });
}

function setTileStream(id: string, stream: MediaStream) {
  const v = $(`v-${id}`) as HTMLVideoElement | null;
  if (!v) return;
  if (v.srcObject !== stream) v.srcObject = stream;
  keepPlaying(v);
  applySink(v);
}

// Remote (unmuted) videos pause on DOM moves / layout changes and don't auto-
// resume the way muted self-views do. Re-play on every pause so they never go
// black. (If autoplay is genuinely blocked, play() rejects and we don't loop.)
function keepPlaying(v: HTMLVideoElement) {
  v.onpause = () => v.play().catch(() => {});
  v.onloadedmetadata = () => v.play().catch(() => {});
  v.play().catch(() => {});
}

function renderTileState(id: string, st: PeerState, hasVideo: boolean) {
  const tile = $(`tile-${id}`);
  if (!tile) return;
  // A camera tile shows the camera; screen shares live in their own tiles.
  const videoOn = hasVideo && st.cam;
  tile.querySelector<HTMLElement>('[data-avatar]')!.classList.toggle('hidden', videoOn);
  (tile.querySelector('video') as HTMLElement).style.visibility = videoOn ? 'visible' : 'hidden';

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

// The tile id of the active presentation: our own local screen tile when we're
// presenting, otherwise a remote peer that's sharing.
function presenterFocusTileId(): string | null {
  if (selfState.screen && $('tile-localscreen')) return 'localscreen';
  for (const p of peers.values()) {
    if (p.state.screen && $(`tile-${p.id}-screen`)) return `${p.id}-screen`;
  }
  if (wbActive && $('tile-whiteboard')) return 'whiteboard'; // board behaves like a presentation
  return null;
}

// The tile that belongs in the big spotlight: a manual pin wins; otherwise the
// active presentation — unless the user has forced grid view.
function focusId(): string | null {
  if (pinnedId && $(`tile-${pinnedId}`)) return pinnedId;
  if (gridOverride) return null;
  return presenterFocusTileId();
}

// The camera self-view always shows the camera (never the screen) — the screen
// lives in its own `localscreen` tile, so mask `screen` off when rendering self.
function renderSelfTile() {
  renderTileState(selfId, { ...selfState, screen: false }, !!localStream?.getVideoTracks().length);
}

// A local-only tile that previews our own screen share (peers receive the screen
// on our main video track instead).
function ensureLocalScreenTile(stream: MediaStream): HTMLElement {
  let tile = $('tile-localscreen');
  if (!tile) {
    tile = createTile('localscreen', 'Your screen', false);
    grid.appendChild(tile);
  }
  tile.classList.add('is-screen');
  tile.querySelector<HTMLElement>('[data-avatar]')!.classList.add('hidden');
  const v = $('v-localscreen') as HTMLVideoElement | null;
  if (v) {
    v.srcObject = stream;
    v.muted = true;
    v.style.visibility = 'visible';
  }
  return tile;
}

function removeLocalScreenTile() {
  $('tile-localscreen')?.remove();
}

// A remote peer's screen share gets its own tile, separate from their camera.
function attachPeerScreen(peer: Peer, stream: MediaStream) {
  let tile = $(`tile-${peer.id}-screen`);
  if (!tile) {
    tile = createTile(`${peer.id}-screen`, `${peer.name}'s screen`, false);
    grid.appendChild(tile);
    tile.classList.add('is-screen');
    tile.querySelector<HTMLElement>('[data-avatar]')!.classList.add('hidden');
  }
  const v = $(`v-${peer.id}-screen`) as HTMLVideoElement | null;
  if (v) {
    if (v.srcObject !== stream) v.srcObject = stream;
    v.muted = false; // play the presenter's shared tab/system audio
    keepPlaying(v);
    applySink(v);
  }
  applyLayout();
}

function applyLayout() {
  const tiles = allTiles();
  const focus = focusId();
  const focusTile = focus ? $(`tile-${focus}`) : null;
  const selfTile = $(`tile-${selfId}`);

  // Reset transient layout classes each pass.
  tiles.forEach((t) => t.classList.remove('tile-pip'));
  grid.classList.remove('relative');

  const screenTilesPresent = tiles.some((t) => t.id === 'tile-localscreen' || t.id.endsWith('-screen') || t.id === 'tile-whiteboard');
  // 1:1 call (just me + one other, no presentation): show the other person big
  // with my own camera as a floating picture-in-picture.
  const oneOnOne = !focusTile && !screenTilesPresent && tiles.length === 2 && !!selfTile;

  if (focusTile) {
    // Presentation / spotlight: focus fills the stage, everyone else is a
    // filmstrip — a right sidebar on wide screens, a bottom row otherwise.
    const wide = window.innerWidth >= 1024;
    stage.classList.toggle('flex-row', wide);
    stage.classList.toggle('flex-col', !wide);
    strip.dataset.orient = wide ? 'v' : 'h';

    grid.style.gridTemplateColumns = '1fr';
    grid.style.gridTemplateRows = '1fr';
    if (focusTile.parentElement !== grid) grid.appendChild(focusTile);
    tiles.forEach((t) => {
      if (t === focusTile) return;
      if (t.parentElement !== strip) strip.appendChild(t);
    });
    strip.classList.remove('hidden');
    strip.classList.add('flex');
  } else if (oneOnOne) {
    // Other person fills the stage; self is a corner PiP overlay.
    stage.classList.remove('flex-row');
    stage.classList.add('flex-col');
    strip.classList.add('hidden');
    strip.classList.remove('flex');
    tiles.forEach((t) => { if (t.parentElement !== grid) grid.appendChild(t); });
    grid.classList.add('relative');
    grid.style.gridTemplateColumns = '1fr';
    grid.style.gridTemplateRows = '1fr';
    selfTile!.classList.add('tile-pip'); // floats; remote tile fills the cell
  } else {
    // Grid: every tile back into the grid, filling computed cells.
    stage.classList.remove('flex-row');
    stage.classList.add('flex-col');
    strip.classList.add('hidden');
    strip.classList.remove('flex');
    tiles.forEach((t) => {
      if (t.parentElement !== grid) grid.appendChild(t);
    });
    const { cols, rows } = computeGrid(tiles.length);
    grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  }

  // Keep the focused tile's controls visible; others follow hover.
  allTiles().forEach((t) => {
    const ctl = t.querySelector<HTMLElement>('[data-ctl]');
    if (ctl) ctl.style.opacity = focusTile && t === focusTile ? '1' : '';
  });

  // Moving a <video> in the DOM pauses it; muted self-views auto-resume but
  // remote (unmuted) videos stay black until we re-play them.
  allTiles().forEach((t) => {
    const v = t.querySelector<HTMLVideoElement>('video');
    if (v?.srcObject) v.play().catch(() => {});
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
  const constraints: MediaStreamConstraints = {
    audio: selectedMicId ? { deviceId: { exact: selectedMicId } } : true,
    video: selectedCamId
      ? { deviceId: { exact: selectedCamId }, width: 1280, height: 720 }
      : { width: 1280, height: 720 },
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

// Fill every device <select> (lobby + in-call popover) that exists.
async function populateDevices() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();

    // Resolve which device id each select should show: prefer the track that's
    // actually live, then the current choice, then the system default / first.
    const resolve = (kind: MediaDeviceKind, current: string, activeId?: string) => {
      const list = devices.filter((d) => d.kind === kind);
      if (activeId && list.some((d) => d.deviceId === activeId)) return activeId;
      if (current && list.some((d) => d.deviceId === current)) return current;
      const def = list.find((d) => d.deviceId === 'default');
      return def?.deviceId ?? list[0]?.deviceId ?? '';
    };
    selectedMicId = resolve('audioinput', selectedMicId, localStream?.getAudioTracks()[0]?.getSettings().deviceId);
    selectedCamId = resolve('videoinput', selectedCamId, localStream?.getVideoTracks()[0]?.getSettings().deviceId);
    selectedSpeakerId = resolve('audiooutput', selectedSpeakerId);

    const fill = (id: string, kind: MediaDeviceKind, label: string, value: string) => {
      const sel = $(id) as HTMLSelectElement | null;
      if (!sel) return;
      sel.innerHTML = '';
      const list = devices.filter((d) => d.kind === kind);
      if (list.length === 0) {
        const o = document.createElement('option');
        o.value = '';
        o.textContent = 'System default';
        sel.appendChild(o);
      }
      list.forEach((d, i) => {
        const o = document.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || `${label} ${i + 1}`;
        sel.appendChild(o);
      });
      sel.value = value;
      if (sel.selectedIndex < 0 && sel.options.length) sel.selectedIndex = 0; // never blank
    };
    fill('sel-mic', 'audioinput', 'Microphone', selectedMicId);
    fill('sel-spk', 'audiooutput', 'Speaker', selectedSpeakerId);
    fill('sel-cam', 'videoinput', 'Camera', selectedCamId);
    fill('panel-mic', 'audioinput', 'Microphone', selectedMicId);
    fill('panel-spk', 'audiooutput', 'Speaker', selectedSpeakerId);
    fill('panel-cam', 'videoinput', 'Camera', selectedCamId);
  } catch {}
}

function applyTrackState() {
  localStream?.getAudioTracks().forEach((t) => (t.enabled = selfState.mic));
  localStream?.getVideoTracks().forEach((t) => (t.enabled = selfState.cam));
}

// Wire a device <select>. kind: 'mic' | 'spk' | 'cam'. inCall switches the live
// stream (replaceTrack); lobby just re-previews. Lobby (sel-*) and in-call
// (call-*) selects stay mirrored.
function bindDeviceSelect(id: string, kind: 'mic' | 'spk' | 'cam', inCall: boolean) {
  const sel = $(id) as HTMLSelectElement | null;
  if (!sel) return;
  sel.addEventListener('change', () => {
    const v = sel.value;
    const twin = id.startsWith('panel-') ? id.replace('panel-', 'sel-') : id.replace('sel-', 'panel-');
    const twinEl = $(twin) as HTMLSelectElement | null;
    if (twinEl) twinEl.value = v;
    if (kind === 'mic') selectedMicId = v;
    else if (kind === 'cam') selectedCamId = v;
    else selectedSpeakerId = v;

    if (kind === 'spk') applySinkToAll();
    else if (inCall) reacquireMedia();
    else restartPreview();
  });
}

// Route a tile's audio output to the selected speaker (Chromium setSinkId).
function applySink(v: HTMLVideoElement | null) {
  if (v && selectedSpeakerId && typeof (v as any).setSinkId === 'function') {
    (v as any).setSinkId(selectedSpeakerId).catch(() => {});
  }
}
function applySinkToAll() {
  document.querySelectorAll<HTMLVideoElement>('#grid video, #strip video').forEach(applySink);
}

// Re-acquire mic/cam with the currently selected devices and swap them into every
// peer connection (used for mid-call device switching).
async function reacquireMedia() {
  const old = localStream;
  const fresh = await getLocalMedia();
  if (!fresh) return;
  localStream = fresh;
  applyTrackState();
  preview.srcObject = fresh;
  if (selfId) setTileStream(selfId, fresh);

  const audio = fresh.getAudioTracks()[0] || null;
  const video = fresh.getVideoTracks()[0] || null;
  for (const p of peers.values()) {
    const audioSender = p.pc.getSenders().find((s) => s.track?.kind === 'audio');
    if (audioSender) await audioSender.replaceTrack(audio).catch(() => {});
    // Don't disturb the camera sender while screen-sharing (it carries the screen elsewhere).
    if (!selfState.screen && p.videoSender) await p.videoSender.replaceTrack(video).catch(() => {});
  }
  old?.getTracks().forEach((t) => t.stop());
  restartSpeakingDetection();
  broadcastState();
}

// ════════════════════════ speaking detection ════════════════════════
let speakingCtx: AudioContext | null = null;

function restartSpeakingDetection() {
  try { speakingCtx?.close(); } catch {}
  speakingCtx = null;
  startSpeakingDetection();
}

function startSpeakingDetection() {
  if (!localStream?.getAudioTracks().length) return;
  const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
  speakingCtx = ctx;
  const src = ctx.createMediaStreamSource(localStream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  src.connect(analyser);
  const data = new Uint8Array(analyser.frequencyBinCount);
  let last = false;
  const tick = () => {
    if (speakingCtx !== ctx) return; // a newer detector took over (device switched)
    analyser.getByteFrequencyData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i];
    const speaking = selfState.mic && sum / data.length > 12;
    if (speaking !== last) {
      last = speaking;
      selfState.speaking = speaking;
      renderSelfTile();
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
  const url = wsURL(`/ws?room=${encodeURIComponent(roomCode)}&name=${encodeURIComponent(selfName)}`);
  ws = new WebSocket(url);
  ws.onopen = () => broadcastState(); // publish our presence (incl. photo) on connect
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
      selfRole = msg.role || 'user';
      relabelSelf();
      setTileRole(selfId, selfRole);
      if (selfRole === 'admin') toast('You joined as host');
      (msg.peers || []).forEach((p) => {
        if (p.id !== selfId) {
          const peer = ensurePeer(p.id, p.name, p.state);
          peer.role = p.role || 'user';
          setTileRole(p.id, peer.role);
        }
      });
      updatePeopleCount();
      break;
    case 'peer-join':
      if (msg.from && msg.from !== selfId) {
        const peer = ensurePeer(msg.from, msg.name || 'Guest');
        peer.role = msg.role || 'user';
        setTileRole(msg.from, peer.role);
        renderPeople();
        toast(`${msg.name || 'Someone'} joined`);
        playJoin();
      }
      break;
    case 'admin':
      applyAdminCommand(msg.payload, msg.name || 'A host', msg.from);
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
    case 'wb-open':
      wbActive = true;
      toast(`${msg.name || 'Someone'} opened the whiteboard`);
      syncWhiteboardPresence(true);
      break;
    case 'wb-close':
      wbActive = false;
      toast(`${msg.name || 'Someone'} closed the whiteboard`);
      syncWhiteboardPresence();
      break;
    case 'wb-snapshot':
      if (msg.payload?.active) wbActive = true;
      if (wbApi) wbApi.applyRemote(msg.payload || {}); // already mounted — just merge
      else { wbSnapshotPending = msg.payload || null; if (wbActive) syncWhiteboardPresence(false); }
      break;
    case 'wb-update':
      wbActive = true;
      if (wbApi) wbApi.applyRemote(msg.payload || {});
      else syncWhiteboardPresence(false); // mount + wb-request the full board
      break;
    case 'wb-cursor':
      if (wbApi && msg.from && msg.from !== selfId) {
        wbApi.applyCursor(msg.from, msg.name || 'Guest', avatarColor(msg.name || 'Guest'), msg.payload || {});
      }
      break;
    case 'wb-viewport':
      // Only mirror the leader who put us in follow mode.
      if (wbMode === 'follow' && msg.from === wbFollowLeader && msg.payload) {
        if (wbApi) wbApi.applyViewport(msg.payload);
        else wbPendingViewport = msg.payload; // board still loading — apply on mount
      }
      break;
    case 'wb-clear':
      wbApi?.clearLocal();
      toast(`${msg.name || 'Someone'} cleared the whiteboard`);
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
    videoSender: null,
    screenSender: null,
    screenAudioSender: null,
    cameraStreamId: null,
    role: 'user',
  };
  peers.set(id, peer);

  // Publish audio. Always keep an audio sender (transceiver) even if mic-less.
  const audioTrack = localStream?.getAudioTracks()[0];
  if (audioTrack) pc.addTrack(audioTrack, localStream!);
  else pc.addTransceiver('audio', { direction: 'sendrecv' });

  // Publish our camera on its own sender (always present, even if camera-off/less).
  const camTrack = localStream?.getVideoTracks()[0];
  if (camTrack) peer.videoSender = pc.addTrack(camTrack, localStream!);
  else peer.videoSender = pc.addTransceiver('video', { direction: 'sendrecv' }).sender;

  // If we're already presenting, also publish the screen (video + tab audio).
  if (selfState.screen && screenStream) {
    const sv = screenStream.getVideoTracks()[0];
    const sa = screenStream.getAudioTracks()[0];
    if (sv) { peer.screenSender = pc.addTrack(sv, screenStream); tuneScreenSender(peer.screenSender); }
    if (sa) peer.screenAudioSender = pc.addTrack(sa, screenStream);
  }

  // Route incoming tracks. The screen-share stream (matched by id) — whether its
  // video OR its tab-audio track — goes to the screen tile; everything else is
  // the camera stream and feeds the peer's main tile.
  pc.ontrack = ({ track, streams }) => {
    const stream = streams[0];
    if (!stream) return;
    const isScreen =
      (!!peer!.state.screenStreamId && stream.id === peer!.state.screenStreamId) ||
      (track.kind === 'video' && peer!.cameraStreamId !== null && stream.id !== peer!.cameraStreamId);
    if (isScreen) {
      peer!.state.screenStreamId = stream.id;
      attachPeerScreen(peer!, stream);
    } else {
      if (track.kind === 'video' && peer!.cameraStreamId === null) peer!.cameraStreamId = stream.id;
      setTileStream(id, stream);
      track.onunmute = () => renderTileState(id, peer!.state, hasVideoTracks(stream));
      renderTileState(id, peer!.state, hasVideoTracks(stream));
    }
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

  setTileAvatar(id, name, peer.state.photo);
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
  $(`tile-${id}-screen`)?.remove();
  peers.delete(id);
  adminLocks.delete(id);
  if (pinnedId === id || pinnedId === `${id}-screen`) pinnedId = null;
  applyLayout();
  updatePeopleCount();
  toast(`${peer.name} left`);
  playLeave();
  wbApi?.removeCursor(id); // clear their live cursor from the board
  adminCanvas.delete(id);  // drop any board restriction we set on them
  if (id === wbFollowLeader) { // our follow leader left — unlock the board
    wbMode = 'edit';
    wbFollowLeader = null;
    wbApi?.setFollow(false);
    wbApi?.setViewMode(false);
    toast('Stopped following — the host left');
  }
}

function updatePeerState(id: string, st: PeerState, name?: string) {
  const peer = peers.get(id);
  if (!peer) return;
  const wasHand = peer.state.hand;
  const wasScreen = peer.state.screen;
  peer.state = { ...peer.state, ...st };
  if (name) peer.name = name;
  setTileAvatar(id, peer.name, peer.state.photo);
  const hasVideo = (($(`v-${id}`) as HTMLVideoElement | null)?.srcObject as MediaStream | null)?.getVideoTracks().length ?? 0;
  renderTileState(id, peer.state, hasVideo > 0);
  if (!wasHand && peer.state.hand) { toast(`✋ ${peer.name} raised their hand`); playHandRaise(); }
  if (!wasScreen && peer.state.screen) {
    gridOverride = false; // auto-focus a new presentation
    toast(`${peer.name} is presenting`);
  }
  if (wasScreen && !peer.state.screen) {
    $(`tile-${id}-screen`)?.remove();
    peer.state.screenStreamId = undefined;
    if (pinnedId === `${id}-screen`) pinnedId = null;
  }
  if (wasScreen !== peer.state.screen) applyLayout();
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
    <span class="mt-1 max-w-[85%] break-words rounded-2xl px-3 py-2 text-sm ${mine ? 'bg-iris/30 text-night-ink' : 'bg-surface-2 text-night-ink'}">${linkify(escapeHtml(text))}</span>`;
  list.appendChild(row);
  list.scrollTop = list.scrollHeight;
  if (!mine && (panelClosed() || currentTab !== 'chat')) {
    unread++;
    markChatUnread();
    notifyChat(name, text);
  }
}

// A short two-tone "blip" for incoming messages (synthesized, no asset needed).
let audioCtx: AudioContext | null = null;
function playBlip() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || (window as any).webkitAudioContext)();
    const ctx = audioCtx;
    if (ctx.state === 'suspended') ctx.resume();
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, t);
    osc.frequency.setValueAtTime(1320, t + 0.08);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.16, t + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.3);
  } catch {}
}

// Presence chimes: a short sequence of soft sine notes. Reuses the shared ctx.
function playChime(freqs: number[], opts: { gain?: number; step?: number; dur?: number } = {}) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || (window as any).webkitAudioContext)();
    const ctx = audioCtx;
    if (ctx.state === 'suspended') ctx.resume();
    const { gain: g = 0.13, step = 0.11, dur = 0.18 } = opts;
    freqs.forEach((f, i) => {
      const t = ctx.currentTime + i * step;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f, t);
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(g, t + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + dur + 0.02);
    });
  } catch {}
}
// Someone joined — bright ascending two-note chime (G5 → D6).
function playJoin() { playChime([784, 1175], { gain: 0.13 }); }
// Someone left — softer descending chime (D5 → A4).
function playLeave() { playChime([587, 440], { gain: 0.11 }); }
// Hand raised — bright quick double note (C6 → G6).
function playHandRaise() { playChime([1047, 1568], { gain: 0.12, step: 0.09, dur: 0.16 }); }

// Google-Meet-style incoming message popup, shown when chat isn't focused.
function notifyChat(name: string, text: string) {
  playBlip();
  let host = $('chat-notify');
  if (!host) {
    host = document.createElement('div');
    host.id = 'chat-notify';
    host.className = 'pointer-events-none fixed bottom-24 left-1/2 z-50 flex w-[min(22rem,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-2';
    document.body.appendChild(host);
  }
  const el = document.createElement('button');
  el.className =
    'glass-night pointer-events-auto flex w-full items-center gap-3 rounded-2xl px-4 py-3 text-left shadow-e5';
  el.style.animation = 'float-up .3s ease';
  el.innerHTML = `
    <span class="grid h-10 w-10 shrink-0 place-items-center rounded-full text-sm font-semibold text-white" style="background:${avatarColor(name)}">${initial(name)}</span>
    <span class="min-w-0 flex-1">
      <span class="block truncate text-sm font-medium text-night-ink">${escapeHtml(name)}</span>
      <span class="block truncate text-sm text-night-body">${escapeHtml(text)}</span>
    </span>
    <span class="text-night-mute">${ICONS.chat}</span>`;
  el.addEventListener('click', () => { openPanel('chat'); el.remove(); });
  host.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .3s, transform .3s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    setTimeout(() => el.remove(), 300);
  }, 5000);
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

const ADMIN_BTN = 'rounded-md bg-surface-3 px-2 py-1 text-xs text-night-body transition-colors hover:bg-surface-2 hover:text-night-ink';

function renderPeople() {
  const list = $('people-list');
  if (!list) return;
  const everyone = [
    { id: selfId, name: `${selfName} (you)`, state: selfState, role: selfRole, self: true },
    ...Array.from(peers.values()).map((p) => ({ id: p.id, name: p.name, state: p.state, role: p.role, self: false })),
  ];
  list.innerHTML = everyone.map((p) => {
    const micOn = p.state?.mic !== false;
    const camOn = p.state?.cam !== false;
    const avatar = `<span class="grid h-8 w-8 shrink-0 place-items-center overflow-hidden rounded-full text-sm font-semibold text-white" style="background:${p.state?.photo ? 'transparent' : avatarColor(p.name)}">${p.state?.photo ? `<img src="${p.state.photo}" alt="" referrerpolicy="no-referrer" class="h-full w-full object-cover">` : initial(p.name)}</span>`;
    const hostBadge = p.role === 'admin' ? '<span class="rounded bg-amber/20 px-1.5 py-0.5 text-[10px] font-medium text-amber">HOST</span>' : '';
    const locks = adminLocks.get(p.id) || new Set<string>();
    // Host controls — only the admin sees these, and never on their own row.
    const adminRow = selfRole === 'admin' && !p.self ? `
      <div class="mt-2 flex flex-wrap gap-1.5">
        <button data-admin="mic" data-target="${p.id}" data-value="${!micOn}" class="${ADMIN_BTN}">${micOn ? 'Mute' : 'Unmute'}</button>
        <button data-admin="cam" data-target="${p.id}" data-value="${!camOn}" class="${ADMIN_BTN}">${camOn ? 'Stop video' : 'Start video'}</button>
        <button data-admin="lock-mic" data-target="${p.id}" class="${ADMIN_BTN} ${locks.has('mic') ? '!bg-amber/25 !text-amber' : ''}">${locks.has('mic') ? 'Unlock mic' : 'Lock mic'}</button>
        <button data-admin="lock-cam" data-target="${p.id}" class="${ADMIN_BTN} ${locks.has('cam') ? '!bg-amber/25 !text-amber' : ''}">${locks.has('cam') ? 'Unlock video' : 'Lock video'}</button>
        <button data-admin="lock-leave" data-target="${p.id}" class="${ADMIN_BTN} ${locks.has('leave') ? '!bg-amber/25 !text-amber' : ''}">${locks.has('leave') ? 'Allow leave' : 'Lock leave'}</button>
        <button data-admin="canvas-view" data-target="${p.id}" class="${ADMIN_BTN} ${adminCanvas.get(p.id) === 'view' ? '!bg-iris/25 !text-iris' : ''}">${adminCanvas.get(p.id) === 'view' ? 'Allow draw' : 'Board view-only'}</button>
        <button data-admin="canvas-follow" data-target="${p.id}" class="${ADMIN_BTN} ${adminCanvas.get(p.id) === 'follow' ? '!bg-mint/25 !text-mint' : ''}">${adminCanvas.get(p.id) === 'follow' ? 'Stop follow' : 'Follow my view'}</button>
        <button data-admin="canvas-block" data-target="${p.id}" class="${ADMIN_BTN} ${adminCanvas.get(p.id) === 'block' ? '!bg-danger/20 !text-danger' : ''}">${adminCanvas.get(p.id) === 'block' ? 'Unblock board' : 'Block board'}</button>
        <button data-admin="kick" data-target="${p.id}" class="${ADMIN_BTN} !text-danger hover:!bg-danger/15">Remove</button>
      </div>` : '';
    return `
      <li class="rounded-lg px-2 py-2 hover:bg-surface-2">
        <div class="flex items-center gap-3">
          ${avatar}
          <span class="min-w-0 flex-1 truncate text-sm text-night-ink">${escapeHtml(p.name)}</span>
          ${hostBadge}
          ${p.state?.hand ? '<span class="text-warning">✋</span>' : ''}
          <span class="${micOn ? 'text-night-mute' : 'text-danger'}">${micOn ? ICONS.wave.replace('13', '15') : ICONS.micOff.replace('13', '15')}</span>
        </div>
        ${adminRow}
      </li>`;
  }).join('');
}

// ════════════════════════ controls ════════════════════════
function setMic(on: boolean) {
  if (selfState.mic === on) return;
  selfState.mic = on;
  applyTrackState();
  paintToggle('btn-mic', !on, true);
  renderSelfTile();
  broadcastState();
  renderPeople();
}

function setCam(on: boolean) {
  if (selfState.cam === on) return;
  selfState.cam = on;
  applyTrackState();
  paintToggle('btn-cam', !on, true);
  renderSelfTile();
  broadcastState();
}

function toggleMic() {
  if (isLocked('btn-mic')) return;
  setMic(!selfState.mic);
}

function toggleCam() {
  if (isLocked('btn-cam')) return;
  setCam(!selfState.cam);
}

// ── admin-imposed control locks ──
function setLock(btnId: string, locked: boolean) {
  if (locked) lockedControls.add(btnId);
  else lockedControls.delete(btnId);
  const btn = $(btnId) as HTMLButtonElement | null;
  if (btn) {
    btn.disabled = locked;
    btn.classList.toggle('opacity-40', locked);
    btn.classList.toggle('pointer-events-none', locked);
    btn.title = locked ? 'Disabled by host' : '';
  }
}
const isLocked = (btnId: string) => lockedControls.has(btnId);

// A host command targeting us (relayed only from verified admins by the server).
function applyAdminCommand(payload: any, adminName: string, fromId?: string) {
  const action = payload?.action;
  const value = !!payload?.value;
  switch (action) {
    case 'mic':
      setMic(value);
      toast(value ? `${adminName} unmuted you` : `${adminName} muted you`);
      break;
    case 'cam':
      setCam(value);
      toast(value ? `${adminName} turned your camera on` : `${adminName} turned your camera off`);
      break;
    case 'lock-mic':
      setLock('btn-mic', value);
      if (value) setMic(false);
      toast(value ? `${adminName} locked your mic` : `${adminName} unlocked your mic`);
      break;
    case 'lock-cam':
      setLock('btn-cam', value);
      if (value) setCam(false);
      toast(value ? `${adminName} locked your camera` : `${adminName} unlocked your camera`);
      break;
    case 'controls':
      (payload?.controls || []).forEach((id: string) => setLock(id, value));
      if ((payload?.controls || []).includes('btn-leave')) {
        toast(value ? `${adminName} disabled your leave button` : `${adminName} re-enabled your leave button`);
      }
      break;
    case 'canvas': {
      const mode = payload?.mode; // 'view' | 'block' | 'follow' | 'allow'
      if (mode === 'view') { wbMode = 'view'; wbFollowLeader = null; toast(`${adminName} made the whiteboard view-only for you`); }
      else if (mode === 'block') { wbMode = 'block'; wbFollowLeader = null; toast(`${adminName} disabled the whiteboard for you`); }
      else if (mode === 'follow') { wbMode = 'follow'; wbFollowLeader = fromId || null; toast(`${adminName} is sharing their board view — your board now follows theirs`); }
      else { wbMode = 'edit'; wbFollowLeader = null; toast(`${adminName} restored your whiteboard access`); }
      syncWhiteboardPresence(wbMode !== 'block' && wbActive);
      break;
    }
    case 'kick':
      toast(`${adminName} removed you from the meeting`);
      setTimeout(leave, 1400);
      break;
  }
}

function sendAdmin(target: string, action: string, value: boolean, controls?: string[]) {
  send({ type: 'admin', to: target, payload: { action, value, controls } });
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

// Cap the screen-share encoder so it can't saturate the uplink (lag fix).
async function tuneScreenSender(sender: RTCRtpSender | null) {
  if (!sender) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    // Ceiling, not target — congestion control stays under the real link. Screen
    // video (esp. moving content) needs far more than a webcam to look smooth.
    params.encodings[0].maxBitrate = 6_000_000; // ~6 Mbps ceiling
    (params.encodings[0] as any).maxFramerate = 30;
    (params as any).degradationPreference = 'maintain-framerate'; // drop resolution, keep fps
    await sender.setParameters(params);
  } catch (e) {
    console.warn('tuneScreenSender failed', e);
  }
}

// Dock present button: start sharing, or — if already sharing — open the
// Meet-style menu ("Present something else" / "Stop sharing").
function onPresentClick() {
  if (selfState.screen) {
    $('present-menu')!.classList.toggle('hidden');
  } else {
    startScreen();
  }
}

// Pop the browser's screen/window/tab picker. Returns null if the user cancels.
async function captureDisplay(): Promise<MediaStream | null> {
  try {
    // Cap resolution/framerate so we don't try to encode a full 4K monitor at
    // 60fps over a home uplink (the main cause of stutter). Capture tab/system
    // audio too (audio:true) so shared videos have sound.
    return await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 30 }, width: { max: 1920 }, height: { max: 1080 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  } catch {
    return null; // user dismissed the picker
  }
}

// Publish a freshly-captured display stream to every peer + the local preview.
function publishScreen(stream: MediaStream) {
  screenStream = stream;
  const screenTrack = stream.getVideoTracks()[0];
  const screenAudio = stream.getAudioTracks()[0] || null; // present only if the user shared audio
  try { (screenTrack as any).contentHint = 'motion'; } catch {} // favour smooth framerate

  // Announce the screen stream id first so peers can route the incoming tracks…
  selfState.screen = true;
  selfState.screenStreamId = stream.id;
  broadcastState();
  // …then publish the screen as additional tracks (camera + mic keep flowing).
  for (const p of peers.values()) {
    try {
      p.screenSender = p.pc.addTrack(screenTrack, stream);
      tuneScreenSender(p.screenSender);
      if (screenAudio) p.screenAudioSender = p.pc.addTrack(screenAudio, stream);
    } catch (e) {
      console.warn('addTrack(screen) failed for', p.id, e);
    }
  }

  ensureLocalScreenTile(stream); // big local preview of our screen
  renderSelfTile();              // keep our camera self-view as the camera
  $('btn-screen')!.classList.add('is-active');
  pinnedId = null;
  gridOverride = false;
  applyLayout();

  // Browser's native "Stop sharing" button.
  screenTrack.onended = () => stopScreen();
}

// Tear down our current screen tracks/senders + local preview WITHOUT leaving
// presentation mode (used when swapping the shared source).
function unpublishScreen() {
  for (const p of peers.values()) {
    if (p.screenSender) { try { p.pc.removeTrack(p.screenSender); } catch {} p.screenSender = null; }
    if (p.screenAudioSender) { try { p.pc.removeTrack(p.screenAudioSender); } catch {} p.screenAudioSender = null; }
  }
  screenStream?.getTracks().forEach((t) => t.stop());
  screenStream = null;
  removeLocalScreenTile();
  if (pinnedId === 'localscreen') pinnedId = null;
}

// Start a brand-new presentation.
async function startScreen() {
  const stream = await captureDisplay();
  if (!stream) return;
  publishScreen(stream);
  toast("You're presenting — everyone can see your screen");
}

// Meet's "Present something else": pick a new source and swap to it while
// staying in presentation mode. Keeps the current share if the user cancels.
async function presentSomethingElse() {
  $('present-menu')!.classList.add('hidden');
  const stream = await captureDisplay();
  if (!stream) return; // cancelled — keep sharing what we had
  unpublishScreen();
  publishScreen(stream);
  toast('Switched what you’re presenting');
}

async function stopScreen() {
  if (!selfState.screen) return;
  $('present-menu')?.classList.add('hidden');
  for (const p of peers.values()) {
    if (p.screenSender) {
      try { p.pc.removeTrack(p.screenSender); } catch {}
      p.screenSender = null;
    }
    if (p.screenAudioSender) {
      try { p.pc.removeTrack(p.screenAudioSender); } catch {}
      p.screenAudioSender = null;
    }
  }
  screenStream?.getTracks().forEach((t) => t.stop());
  screenStream = null;
  removeLocalScreenTile();
  if (pinnedId === 'localscreen') pinnedId = null;

  selfState.screen = false;
  selfState.screenStreamId = undefined;
  renderSelfTile();
  $('btn-screen')!.classList.remove('is-active');
  broadcastState();
  applyLayout();
}

// ════════════════════════ whiteboard ════════════════════════
// A full board snapshot received before the Excalidraw module finished loading.
let wbSnapshotPending: { active?: boolean; elements?: any[]; files?: Record<string, any> } | null = null;
// A leader viewport (follow mode) received while the board was still loading.
let wbPendingViewport: any = null;

// Build (once) the whiteboard tile: an Excalidraw root + a clear/export toolbar
// + a click-catcher that makes the board switchable when it's a filmstrip thumb.
function ensureWhiteboardTile(): HTMLElement {
  let tile = $('tile-whiteboard');
  if (tile) return tile;
  tile = createTile('whiteboard', 'Whiteboard', false);
  tile.classList.add('is-whiteboard');
  tile.querySelector('video')?.remove();
  tile.querySelector('[data-avatar]')?.remove();
  tile.querySelector('[data-hand]')?.remove();

  const root = document.createElement('div');
  root.id = 'wb-root';
  root.className = 'wb-root';
  tile.insertBefore(root, tile.firstChild);

  const catcher = document.createElement('div'); // CSS shows it only in the strip
  catcher.className = 'wb-catch';
  tile.insertBefore(catcher, root.nextSibling);

  const tools = document.createElement('div');
  tools.className = 'wb-tools';
  tools.innerHTML = `
    <div class="relative">
      <button data-wb="bg" class="wb-tool">Background ▾</button>
      <div class="wb-bg-menu hidden">
        <button data-wb-bg="#ffffff" class="wb-swatch" style="background:#ffffff" title="White"></button>
        <button data-wb-bg="#f8f5ec" class="wb-swatch" style="background:#f8f5ec" title="Cream"></button>
        <button data-wb-bg="#e9edf2" class="wb-swatch" style="background:#e9edf2" title="Light gray"></button>
        <button data-wb-bg="#1e1e1e" class="wb-swatch" style="background:#1e1e1e" title="Dark"></button>
        <button data-wb-bg="#0b3d2e" class="wb-swatch" style="background:#0b3d2e" title="Chalkboard"></button>
        <label class="wb-swatch wb-swatch-custom" title="Custom colour"><input type="color" data-wb-bg-custom></label>
      </div>
    </div>
    <button data-wb="clear" class="wb-tool">Clear</button>
    <div class="relative">
      <button data-wb="export" class="wb-tool">Save ▾</button>
      <div class="wb-export-menu hidden">
        <button data-wb-fmt="png">PNG</button>
        <button data-wb-fmt="jpg">JPG</button>
        <button data-wb-fmt="pdf">PDF</button>
      </div>
    </div>`;
  tile.appendChild(tools);
  bindWhiteboardTools(tile);
  grid.appendChild(tile);
  return tile;
}

function bindWhiteboardTools(tile: HTMLElement) {
  // Background colour
  const bgMenu = tile.querySelector('.wb-bg-menu')!;
  tile.querySelector('[data-wb="bg"]')!.addEventListener('click', (e) => {
    e.stopPropagation();
    bgMenu.classList.toggle('hidden');
  });
  tile.querySelectorAll<HTMLElement>('[data-wb-bg]').forEach((b) =>
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      bgMenu.classList.add('hidden');
      wbApi?.setBackground(b.dataset.wbBg!);
    })
  );
  tile.querySelector<HTMLInputElement>('[data-wb-bg-custom]')!.addEventListener('input', (e) => {
    wbApi?.setBackground((e.target as HTMLInputElement).value);
  });

  tile.querySelector('[data-wb="clear"]')!.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!confirm('Clear the whiteboard for everyone? This can’t be undone.')) return;
    wbApi?.clearLocal();
    send({ type: 'wb-clear' });
    toast('Whiteboard cleared');
  });
  const menu = tile.querySelector('.wb-export-menu')!;
  tile.querySelector('[data-wb="export"]')!.addEventListener('click', (e) => {
    e.stopPropagation();
    menu.classList.toggle('hidden');
  });
  tile.querySelectorAll<HTMLElement>('[data-wb-fmt]').forEach((b) =>
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      menu.classList.add('hidden');
      try { await wbApi?.exportAs(b.dataset.wbFmt as 'png' | 'jpg' | 'pdf'); }
      catch (err: any) { toast(err?.message || 'Export failed'); }
    })
  );
  // Close both popups on any outside click (tool buttons stopPropagation, so this
  // only fires for clicks elsewhere).
  document.addEventListener('click', () => { bgMenu.classList.add('hidden'); menu.classList.add('hidden'); });
}

// Lazy-load Excalidraw and mount it into the tile (idempotent).
async function ensureWhiteboard(): Promise<WhiteboardApi | null> {
  if (wbApi) return wbApi;
  if (wbLoading) return wbLoading;
  wbLoading = (async () => {
    const root = ensureWhiteboardTile().querySelector<HTMLElement>('#wb-root')!;
    try {
      const mod = await import('./whiteboard');
      wbApi = mod.initWhiteboard(root, {
        viewMode: wbMode !== 'edit',
        initial: wbSnapshotPending || undefined,
        onLocalChange: (payload) => send({ type: 'wb-update', payload }),
        onCursor: (payload) => send({ type: 'wb-cursor', payload }),
        onViewport: (vp) => { if (hasFollowers()) send({ type: 'wb-viewport', payload: vp }); },
      });
      // Pull the current board once per mount: use the snapshot we already have,
      // otherwise ask the server for it.
      if (wbSnapshotPending) wbSnapshotPending = null;
      else send({ type: 'wb-request' });
      if (wbPendingViewport) { wbApi?.applyViewport(wbPendingViewport); wbPendingViewport = null; }
    } catch (e) {
      console.error('whiteboard load failed', e);
      toast('⚠ Whiteboard failed to load');
      wbApi = null;
    }
    wbLoading = null;
    return wbApi;
  })();
  return wbLoading;
}

// Reconcile the local board UI with room state (wbActive) + our permission (wbMode).
async function syncWhiteboardPresence(focus = false) {
  $('btn-whiteboard')?.classList.toggle('is-active', wbActive && wbMode !== 'block');
  if (!wbActive || wbMode === 'block') { teardownWhiteboard(); return; }
  const inst = await ensureWhiteboard();
  if (!inst) return;
  inst.setViewMode(wbMode === 'view' || wbMode === 'follow'); // follow implies view-only
  inst.setFollow(wbMode === 'follow');
  if (focus) { pinnedId = 'whiteboard'; gridOverride = false; }
  applyLayout();
}

// Am I an admin currently leading at least one follower?
function hasFollowers(): boolean {
  return selfRole === 'admin' && [...adminCanvas.values()].includes('follow');
}

function teardownWhiteboard() {
  if (!wbApi && !$('tile-whiteboard')) return;
  wbApi?.destroy();
  wbApi = null;
  wbLoading = null;
  if (pinnedId === 'whiteboard') pinnedId = null;
  $('tile-whiteboard')?.remove();
  applyLayout();
}

// Dock button: open the board for the room, or close it (state is retained).
function toggleWhiteboard() {
  if (wbMode === 'block') { toast('A host has disabled the whiteboard for you'); return; }
  if (wbActive) {
    wbActive = false;
    send({ type: 'wb-close' });
    syncWhiteboardPresence();
    toast('Whiteboard closed');
  } else {
    wbActive = true;
    send({ type: 'wb-open' });
    syncWhiteboardPresence(true);
    toast('Whiteboard opened');
  }
}

function toggleHand() {
  selfState.hand = !selfState.hand;
  $('btn-hand')!.classList.toggle('is-active', selfState.hand);
  renderSelfTile();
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

// ════════════════════════ lobby account widget ════════════════════════
const G_ICON =
  '<svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.9 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.5 6.1 29.5 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.3-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 16 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.5 6.1 29.5 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 10-2 13.6-5.2l-6.3-5.2C29.2 35.1 26.7 36 24 36c-5.3 0-9.7-3.1-11.3-7.5l-6.5 5C9.6 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.1-4 5.6l6.3 5.2C41.4 35.5 44 30.2 44 24c0-1.3-.1-2.3-.4-3.5z"/></svg>';

function renderLobbyAccount(me: any) {
  const host = $('lobby-account');
  if (!host) return;
  if (!me?.google_enabled) {
    host.innerHTML = '';
    return;
  }
  const ret = `?return=${encodeURIComponent(location.pathname)}`;

  if (me.authenticated && me.user) {
    const u = me.user;
    const av = u.picture
      ? `<img src="${u.picture}" alt="" referrerpolicy="no-referrer" class="h-8 w-8 rounded-full object-cover">`
      : `<span class="grid h-8 w-8 place-items-center rounded-full bg-surface-3 text-sm font-semibold text-night-ink">${initial(u.name || '?')}</span>`;
    host.innerHTML = `
      <div class="relative">
        <button id="lacct-btn" class="glass-night flex items-center gap-2 rounded-full py-1 pl-1 pr-3 transition-colors hover:bg-surface-3">
          ${av}<span class="text-sm font-medium text-night-ink">${escapeHtml((u.name || 'Account').split(' ')[0])}</span>
        </button>
        <div id="lacct-menu" class="absolute right-0 z-50 mt-2 hidden w-60 rounded-xl bg-surface-2 p-1 shadow-e5">
          <div class="flex items-center gap-3 px-3 py-2.5">
            ${av}
            <div class="min-w-0">
              <p class="truncate text-sm font-medium text-night-ink">${escapeHtml(u.name || '')}</p>
              <p class="truncate text-xs text-night-mute">${escapeHtml(u.email || '')}</p>
            </div>
          </div>
          <div class="my-1 h-px bg-night-hairline"></div>
          <a href="${api('/api/auth/google/login')}${ret}&prompt=select_account" class="block rounded-lg px-3 py-2 text-sm text-night-body transition-colors hover:bg-surface-3 hover:text-night-ink">Switch account</a>
          <a href="${api('/api/auth/logout')}${ret}" class="block rounded-lg px-3 py-2 text-sm text-night-body transition-colors hover:bg-surface-3 hover:text-night-ink">Sign out</a>
        </div>
      </div>`;
    const btn = $('lacct-btn');
    const menu = $('lacct-menu');
    btn?.addEventListener('click', (e) => { e.stopPropagation(); menu?.classList.toggle('hidden'); });
    document.addEventListener('click', (e) => { if (!host.contains(e.target as Node)) menu?.classList.add('hidden'); });
  } else {
    host.innerHTML = `
      <a href="${api('/api/auth/google/login')}${ret}" class="glass-night inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-night-ink transition-colors hover:bg-surface-3">
        ${G_ICON} Sign in
      </a>`;
  }
}

// ════════════════════════ membership gate ════════════════════════
let canJoin = true;

// Invite-only: only signed-in members may join. Blocks the Join button and
// offers sign-in / request-invite as appropriate.
function gateLobby(me: any) {
  const notice = $('lobby-notice');
  const joinBtn = $('btn-join') as HTMLButtonElement | null;
  if (!notice || !joinBtn) return;

  // OAuth not configured → open mode.
  if (!me || me.google_enabled === false) { canJoin = true; return; }
  if (me.authenticated && me.member) { canJoin = true; return; }

  canJoin = false;
  joinBtn.classList.add('hidden');
  const ret = `?return=${encodeURIComponent(location.pathname)}`;

  if (me.authenticated && !me.member) {
    notice.innerHTML = `
      <div class="rounded-xl bg-surface-2 p-4 text-sm">
        <p class="font-medium text-night-ink">Zmeet is invite-only</p>
        <p class="mt-1 text-night-body">Your account isn't on the list yet. Request access and we'll email you when you're in.</p>
        <button id="req-invite" class="btn btn-aurora btn-lg mt-3 w-full">Request an invite</button>
      </div>`;
    $('req-invite')?.addEventListener('click', requestInvite);
  } else {
    notice.innerHTML = `
      <div class="rounded-xl bg-surface-2 p-4 text-sm">
        <p class="font-medium text-night-ink">Sign in to join</p>
        <p class="mt-1 text-night-body">Zmeet is invite-only — sign in with Google to join this meeting.</p>
        <a href="${api('/api/auth/google/login')}${ret}" class="btn btn-aurora btn-lg mt-3 w-full">${G_ICON}&nbsp; Sign in with Google</a>
      </div>`;
  }
}

async function requestInvite() {
  const btn = $('req-invite') as HTMLButtonElement | null;
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    const res = await fetch(api('/api/invite-request'), { method: 'POST', credentials: 'include' });
    const d = await res.json();
    if (d.member) return location.reload();
    btn.textContent = d.ok ? '✓ Request sent' : 'Try again';
    if (d.ok) toast("Invite requested — we'll email you when you're in");
    else btn.disabled = false;
  } catch {
    btn.disabled = false;
    btn.textContent = 'Request an invite';
  }
}

// ════════════════════════ lobby + join ════════════════════════
async function initLobby() {
  $('lobby-code')!.textContent = roomCode;
  $('room-code')!.textContent = `zmeet.online/${roomCode}`;
  selfName = localStorage.getItem('zmeet-name') || '';

  // Prefer the signed-in Google identity (name + photo) when available.
  let me: any = null;
  try {
    const res = await fetch(api('/api/auth/me'), { credentials: 'include' });
    me = await res.json();
    if (me?.authenticated && me.user) {
      if (me.user.name) selfName = me.user.name;
      selfPhoto = me.user.picture || '';
    }
  } catch {}
  ($('name-input') as HTMLInputElement).value = selfName;
  if (selfPhoto) paintAvatar(previewAvatar.querySelector('span'), selfName, selfPhoto);
  renderLobbyAccount(me);
  gateLobby(me);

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
  bindDeviceSelect('sel-mic', 'mic', false);
  bindDeviceSelect('sel-spk', 'spk', false);
  bindDeviceSelect('sel-cam', 'cam', false);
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
  if (!canJoin) return; // invite-only gate
  const nameInput = $('name-input') as HTMLInputElement;
  selfName = (nameInput.value.trim() || 'Guest').slice(0, 48);
  localStorage.setItem('zmeet-name', selfName);
  if (selfPhoto) selfState.photo = selfPhoto;

  // build self tile
  const selfTile = createTile('self', selfName, true);
  selfTile.id = 'tile-self';
  (selfTile.querySelector('video') as HTMLElement).id = 'v-self';
  grid.appendChild(selfTile);
  paintAvatar(selfTile.querySelector('[data-ava]'), selfName, selfPhoto);
  if (localStream) setTileStream('self', localStream);

  lobby.classList.add('hidden');
  call.classList.remove('hidden');
  call.classList.add('flex');

  // initial self render
  selfId = 'self';
  renderSelfTile();
  paintToggle('btn-mic', !selfState.mic, true);
  paintToggle('btn-cam', !selfState.cam, true);
  applyLayout();
  updatePeopleCount();
  playJoin(); // own join chime (button click already unlocked audio)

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
  $('btn-screen')!.addEventListener('click', (e) => { e.stopPropagation(); onPresentClick(); });
  $('btn-whiteboard')!.addEventListener('click', toggleWhiteboard);
  $('present-switch')!.addEventListener('click', presentSomethingElse);
  $('present-stop')!.addEventListener('click', stopScreen);
  // Close the present menu on any outside click.
  document.addEventListener('click', (e) => {
    const menu = $('present-menu');
    if (menu && !menu.contains(e.target as Node) && (e.target as HTMLElement)?.id !== 'btn-screen') {
      menu.classList.add('hidden');
    }
  });
  $('btn-hand')!.addEventListener('click', toggleHand);
  $('btn-captions')!.addEventListener('click', toggleCaptions);
  $('btn-chat')!.addEventListener('click', () => openPanel('chat'));
  $('btn-people')!.addEventListener('click', () => openPanel('people'));

  // In-call device pickers live in the People panel (reliable slide-in).
  bindDeviceSelect('panel-mic', 'mic', true);
  bindDeviceSelect('panel-spk', 'spk', true);
  bindDeviceSelect('panel-cam', 'cam', true);
  // The gear opens the People panel (where the device pickers are).
  $('btn-settings')!.addEventListener('click', () => { populateDevices(); openPanel('people'); });

  // Host controls in the People panel (delegated — survives list re-renders).
  $('people-list')!.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-admin]');
    if (!btn || selfRole !== 'admin') return;
    const action = btn.dataset.admin!;
    const target = btn.dataset.target!;
    const peer = peers.get(target);
    if (action === 'mic' || action === 'cam') {
      sendAdmin(target, action, btn.dataset.value === 'true');
    } else if (action === 'lock-mic' || action === 'lock-cam' || action === 'lock-leave') {
      const ctl = action === 'lock-mic' ? 'mic' : action === 'lock-cam' ? 'cam' : 'leave';
      const set = adminLocks.get(target) || new Set<string>();
      const lock = !set.has(ctl);
      if (lock) set.add(ctl); else set.delete(ctl);
      adminLocks.set(target, set);
      if (ctl === 'mic') sendAdmin(target, 'lock-mic', lock);
      else if (ctl === 'cam') sendAdmin(target, 'lock-cam', lock);
      else sendAdmin(target, 'controls', lock, ['btn-leave']);
      const label = ctl === 'mic' ? 'mic' : ctl === 'cam' ? 'camera' : 'leave button';
      if (peer) toast(`${lock ? 'Locked' : 'Unlocked'} ${peer.name}'s ${label}`);
      renderPeople();
    } else if (action === 'canvas-view' || action === 'canvas-block' || action === 'canvas-follow') {
      const want = action === 'canvas-view' ? 'view' : action === 'canvas-block' ? 'block' : 'follow';
      const cur = adminCanvas.get(target);
      const next = cur === want ? 'allow' : want; // toggle off, or switch modes (mutually exclusive)
      if (next === 'allow') adminCanvas.delete(target);
      else adminCanvas.set(target, next as 'view' | 'block' | 'follow');
      send({ type: 'admin', to: target, payload: { action: 'canvas', mode: next } });
      // Push our current view once so a new follower jumps to it immediately.
      if (next === 'follow' && wbApi) { const vp = wbApi.getViewport(); if (vp) send({ type: 'wb-viewport', payload: vp }); }
      if (peer) {
        toast(next === 'view' ? `${peer.name}: board view-only`
          : next === 'block' ? `${peer.name}: board blocked`
          : next === 'follow' ? `${peer.name} now follows your board view`
          : `${peer.name}: board access restored`);
      }
      renderPeople();
    } else if (action === 'kick') {
      sendAdmin(target, 'kick', true);
      if (peer) toast(`Removing ${peer.name}…`);
    }
  });
  $('btn-copy')!.addEventListener('click', copyLink);
  $('btn-panel-close')!.addEventListener('click', () => { $('panel')!.classList.add('hidden'); $('btn-chat')!.classList.remove('is-active'); $('btn-people')!.classList.remove('is-active'); });
  $('tab-chat')!.addEventListener('click', () => setTab('chat'));
  $('tab-people')!.addEventListener('click', () => setTab('people'));
  $('btn-layout')!.addEventListener('click', () => {
    if (focusId()) {
      // Currently spotlighting → drop to grid.
      gridOverride = true;
      pinnedId = null;
      toast('Grid view');
    } else {
      // Currently grid → spotlight the presenter if there is one.
      gridOverride = false;
      toast(presenterFocusTileId() ? 'Spotlight view' : 'Grid view');
    }
    applyLayout();
  });

  $('btn-react')!.addEventListener('click', () => {
    $('react-tray')!.classList.toggle('hidden');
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
    const ev = e as KeyboardEvent;
    // Don't hijack shortcuts during text entry or with modifiers (e.g. Cmd+C to copy).
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const t = e.target as HTMLElement;
    if (t?.tagName === 'INPUT' || t?.tagName === 'TEXTAREA' || t?.isContentEditable) return;
    if (ev.key === 'd') toggleMic();
    if (ev.key === 'e') toggleCam();
    if (ev.key === 'c') openPanel('chat');
  });
}

function leave() {
  playLeave(); // own leave chime
  peers.forEach((p) => p.pc.close());
  localStream?.getTracks().forEach((t) => t.stop());
  screenStream?.getTracks().forEach((t) => t.stop());
  ws?.close();
  setTimeout(() => { location.href = '/'; }, 380); // let the chime finish before we navigate
}

// ════════════════════════ boot ════════════════════════
initLobby();
