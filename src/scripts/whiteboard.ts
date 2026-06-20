// Lazy-loaded collaborative whiteboard built on Excalidraw. Imported only when
// someone opens the board, so React + Excalidraw never weigh down meeting load.
//
// Sync model: every local element change is broadcast (debounced) as a diff of
// changed elements; remote diffs are merged by element version (last-write-wins).
// Each element's last-seen version is tracked so applying a remote update never
// echoes back as a "local" change. Live pointers are shown as Excalidraw
// collaborators with the sender's name + colour.
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Excalidraw, exportToBlob, exportToCanvas } from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
import { jsPDF } from 'jspdf';

export interface WhiteboardApi {
  applyRemote(payload: { elements?: any[]; files?: Record<string, any>; background?: string }): void;
  applyCursor(id: string, name: string, color: string, p: { x: number; y: number; button?: string; selectedIds?: string[] }): void;
  removeCursor(id: string): void;
  clearLocal(): void;
  setViewMode(v: boolean): void;
  setBackground(color: string): void;
  applyViewport(vp: Viewport): void;       // follower: lock our view to a leader's
  setFollow(locked: boolean): void;        // follower: enable/disable viewport lock
  getViewport(): Viewport | null;          // leader: read current scroll/zoom
  exportAs(fmt: 'png' | 'jpg' | 'pdf'): Promise<void>;
  destroy(): void;
}

interface Viewport { scrollX: number; scrollY: number; zoom: number; width: number; height: number }

interface InitOpts {
  viewMode: boolean;
  initial?: { elements?: any[]; files?: Record<string, any>; background?: string };
  onLocalChange: (payload: { elements: any[]; files: Record<string, any>; background?: string }) => void;
  onCursor: (p: { x: number; y: number; button?: string }) => void;
  onViewport?: (vp: Viewport) => void; // leader: our scroll/zoom changed
}

export function initWhiteboard(container: HTMLElement, opts: InitOpts): WhiteboardApi {
  const elements = new Map<string, any>();   // authoritative element set (incl. deleted)
  const known = new Map<string, number>();   // last-seen version per element id
  const sentFiles = new Set<string>();        // file ids we've already broadcast
  const collaborators = new Map<string, any>();
  let api: any = null;
  let ready = false;
  let viewMode = opts.viewMode;
  let currentBg = opts.initial?.background || '#ffffff'; // canvas background (shared, white default)
  const pendingRemote: Array<{ elements?: any[]; files?: Record<string, any>; background?: string }> = [];

  // seed from any snapshot we already have
  for (const el of opts.initial?.elements || []) {
    if (el?.id) { elements.set(el.id, el); known.set(el.id, el.version || 0); }
  }

  const root: Root = createRoot(container);

  // ── debounced outgoing change batching ──
  let outEls = new Map<string, any>();
  let outFiles: Record<string, any> = {};
  let outBg: string | null = null;
  let flushTimer: number | null = null;
  function flush() {
    flushTimer = null;
    if (outEls.size === 0 && Object.keys(outFiles).length === 0 && outBg == null) return;
    const payload: { elements: any[]; files: Record<string, any>; background?: string } = {
      elements: Array.from(outEls.values()),
      files: outFiles,
    };
    if (outBg != null) payload.background = outBg;
    opts.onLocalChange(payload);
    outEls = new Map();
    outFiles = {};
    outBg = null;
  }
  function schedule() { if (flushTimer == null) flushTimer = window.setTimeout(flush, 80); }
  function queueChange(els: any[], files: Record<string, any>) {
    for (const el of els) outEls.set(el.id, el);
    Object.assign(outFiles, files);
    schedule();
  }

  function onChange(els: readonly any[], state: any, files: any) {
    // background colour changed (via Excalidraw's own picker or our swatches)
    if (state?.viewBackgroundColor && state.viewBackgroundColor !== currentBg) {
      currentBg = state.viewBackgroundColor;
      outBg = currentBg;
      schedule();
    }
    const local: any[] = [];
    for (const el of els) {
      const k = known.get(el.id);
      if (k === undefined || el.version > k) {
        known.set(el.id, el.version);
        elements.set(el.id, el);
        local.push(el);
      }
    }
    if (!local.length) return;
    const filesOut: Record<string, any> = {};
    for (const el of local) {
      const fid = el.fileId;
      if (fid && files?.[fid] && !sentFiles.has(fid)) { filesOut[fid] = files[fid]; sentFiles.add(fid); }
    }
    queueChange(local, filesOut);
  }

  let lastCursor = 0;
  function onPointerUpdate(p: any) {
    const now = Date.now();
    if (now - lastCursor < 55) return; // ~18fps is plenty for cursors
    lastCursor = now;
    if (p?.pointer) opts.onCursor({ x: p.pointer.x, y: p.pointer.y, button: p.button });
  }

  // ── follow-my-view (viewport sync) ──
  let followLocked = false;       // we're following a leader: lock our viewport
  let lastLeaderVp: Viewport | null = null;
  let applyingVp = false;         // suppress the scroll-change our own apply triggers
  let lastVpSent = 0;
  function onScrollChange(scrollX: number, scrollY: number, zoom: any) {
    if (applyingVp) { applyingVp = false; return; } // this move was programmatic
    if (followLocked) { if (lastLeaderVp) applyViewport(lastLeaderVp); return; } // snap back
    if (!opts.onViewport) return;
    const now = Date.now();
    if (now - lastVpSent < 70) return;
    lastVpSent = now;
    const st = api?.getAppState?.() || {};
    opts.onViewport({ scrollX, scrollY, zoom: zoom?.value ?? zoom ?? 1, width: st.width || 0, height: st.height || 0 });
  }

  // Move our viewport so the leader's view centre sits at our centre, at the
  // leader's zoom — identical content even if our canvas size differs.
  function applyViewport(vp: Viewport) {
    lastLeaderVp = vp;
    if (!ready || !api) return;
    const st = api.getAppState();
    const w = st.width || vp.width, h = st.height || vp.height;
    const z = vp.zoom || 1;
    const sceneCx = vp.width / 2 / z - vp.scrollX;
    const sceneCy = vp.height / 2 / z - vp.scrollY;
    applyingVp = true;
    api.updateScene({ appState: { scrollX: w / 2 / z - sceneCx, scrollY: h / 2 / z - sceneCy, zoom: { value: z } } });
  }

  function render() {
    root.render(
      createElement(Excalidraw as any, {
        excalidrawAPI: (a: any) => {
          api = a;
          ready = true;
          if (elements.size) a.updateScene({ elements: Array.from(elements.values()) });
          a.updateScene({ appState: { viewBackgroundColor: currentBg } }); // white (or restored) default
          // flush anything that arrived before mount
          while (pendingRemote.length) applyRemote(pendingRemote.shift()!);
          if (collaborators.size) a.updateScene({ collaborators: new Map(collaborators) });
          if (followLocked && lastLeaderVp) applyViewport(lastLeaderVp); // jump to leader's view on mount
        },
        onChange,
        onPointerUpdate,
        onScrollChange,
        isCollaborating: true,
        viewModeEnabled: viewMode,
        // Light theme renders colours literally (the dark theme applies an invert
        // filter to the canvas, which turns a white background dark).
        theme: 'light',
        initialData: { elements: opts.initial?.elements || [], appState: { viewBackgroundColor: currentBg }, scrollToContent: true },
        UIOptions: { canvasActions: { loadScene: false, saveToActiveFile: false } },
      })
    );
  }
  render();

  function applyRemote(payload: { elements?: any[]; files?: Record<string, any>; background?: string }) {
    if (!ready || !api) { pendingRemote.push(payload); return; }
    if (payload.background && payload.background !== currentBg) {
      currentBg = payload.background; // set first so the resulting onChange doesn't echo
      api.updateScene({ appState: { viewBackgroundColor: payload.background } });
    }
    if (payload.files) {
      const arr = Object.values(payload.files);
      if (arr.length) { try { api.addFiles(arr); } catch {} }
    }
    let touched = false;
    for (const el of payload.elements || []) {
      if (!el?.id) continue;
      const k = known.get(el.id);
      if (k === undefined || (el.version || 0) >= k) {
        known.set(el.id, el.version || 0);
        elements.set(el.id, el);
        touched = true;
      }
    }
    if (touched) api.updateScene({ elements: Array.from(elements.values()) });
  }

  function pushCollaborators() {
    if (ready && api) api.updateScene({ collaborators: new Map(collaborators) });
  }

  function downloadBlob(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return {
    applyRemote,
    applyCursor(id, name, color, p) {
      collaborators.set(id, {
        id,
        username: name,
        pointer: { x: p.x, y: p.y },
        button: p.button || 'up',
        selectedElementIds: {},
        color: { background: color, stroke: color },
      });
      pushCollaborators();
    },
    removeCursor(id) {
      if (collaborators.delete(id)) pushCollaborators();
    },
    clearLocal() {
      elements.clear(); known.clear(); sentFiles.clear();
      if (ready && api) api.updateScene({ elements: [] });
    },
    setViewMode(v) {
      if (v === viewMode) return;
      viewMode = v;
      render();
    },
    setBackground(color) {
      if (api) api.updateScene({ appState: { viewBackgroundColor: color } }); // onChange broadcasts it
    },
    applyViewport(vp) { applyViewport(vp); },
    setFollow(locked) { followLocked = locked; if (locked && lastLeaderVp) applyViewport(lastLeaderVp); },
    getViewport() {
      if (!api) return null;
      const st = api.getAppState();
      return { scrollX: st.scrollX, scrollY: st.scrollY, zoom: st.zoom?.value ?? 1, width: st.width, height: st.height };
    },
    async exportAs(fmt) {
      if (!api) return;
      const els = api.getSceneElements();
      if (!els.length) throw new Error('The board is empty');
      const appState = { ...api.getAppState(), exportBackground: true, viewBackgroundColor: currentBg, exportWithDarkMode: false };
      const files = api.getFiles();
      if (fmt === 'pdf') {
        const canvas = await exportToCanvas({ elements: els, appState, files });
        const img = canvas.toDataURL('image/png');
        const pdf = new jsPDF({
          orientation: canvas.width >= canvas.height ? 'landscape' : 'portrait',
          unit: 'pt',
          format: [canvas.width, canvas.height],
        });
        pdf.addImage(img, 'PNG', 0, 0, canvas.width, canvas.height);
        pdf.save('whiteboard.pdf');
        return;
      }
      const blob = await exportToBlob({
        elements: els,
        appState,
        files,
        mimeType: fmt === 'jpg' ? 'image/jpeg' : 'image/png',
        quality: 0.92,
      });
      downloadBlob(blob, `whiteboard.${fmt}`);
    },
    destroy() {
      if (flushTimer != null) { clearTimeout(flushTimer); flushTimer = null; }
      try { root.unmount(); } catch {}
      container.innerHTML = '';
    },
  };
}
