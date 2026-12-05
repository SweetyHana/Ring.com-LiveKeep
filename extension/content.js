/**
 * LiveKeep for Ring.com — Content Script (ISOLATED World)
 *
 * Runs locally on Ring.com pages to:
 *  1. Detect interrupted or ended Ring Live View sessions across 6 UI languages.
 *  2. Trigger Ring's reconnect controls via the service worker's MAIN-world click bridge.
 *  3. Discover cameras from Ring's already-loaded page state (read-only, zero network calls).
 *  4. Render low-resolution local <video> preview frames and toggle on-page Sound/Mic buttons.
 */
(() => {
  'use strict';

  // Core polling intervals, click cooldowns, and freeze-recovery thresholds.
  const CONFIG = {
    version: '1.0.0',
    normalScanMs: 1500,
    mutationDebounceMs: 300,
    reconnectCooldownMs: 5500,
    maxFailedClicksBeforeReload: 3,
    stallAfterMs: 12000,
    reloadStallAfterMs: 45000,
    reloadCooldownMs: 120000,
    maxClicksPerMinute: 10,
    maxLogEntries: 12,
    debug: false
  };

  const SETTINGS_KEY = 'livekeepSettings';
  const RELOAD_STORAGE_KEY = 'livekeep_last_reload_at';
  const KEEP_AWAKE_STORAGE_KEY = 'livekeep_keep_tab_active';
  const KEEP_AWAKE_EVENT = 'livekeep:keep-awake-config';
  const CLICK_STAMP_ATTR = 'livekeepLastClickAt';
  const CLICK_TOKEN_ATTR = 'data-livekeep-click-token';

  const state = {
    lastReconnectAt: 0,
    lastUnpauseAt: 0,
    clickTimes: [],
    failedClickCount: 0,
    liveSeen: false,
    streamDeadSince: 0,
    lastReportedBadge: '',
    lastMediaToggleAt: 0,
    videoState: new WeakMap(),
    mutationTimer: null,
    logs: [],
    settings: {
      enabled: true,
      autoReloadOnFreeze: true,
      keepTabActive: true,
      soundEnabled: false
    }
  };

  // Authoritative Ring.com DOM test IDs for modals, Live View containers, and media controls.
  const RING_UI = Object.freeze({
    errorPanel: '[data-testid^="live-view__error-modal__"]',
    errorButton: '[data-testid="video-error__button"]',
    errorMessage: '[data-testid="video-error__message"]',
    pausedModal: '[data-testid="live-view__global-reconnect-modal"]',
    pausedButton: '[data-testid="modal__accept-button"]',
    liveViewContainer: '[data-testid="lv-manager"],[data-testid="lv-cam__cam-container"],#mclv-fullscreem-container',
    soundButton: '[data-testid="live-view-controls__sound"]',
    micButton: '[data-testid="live-view-controls__mic"]'
  });

  // Dashboard controls that must never be clicked automatically as reconnect buttons.
  const EXCLUDED_TESTIDS = new Set([
    'device-preview-list__start-live-views-button',
    'camera-preview-tile__tile-action'
  ]);

  // Multi-language reconnect button matching (EN, DE, FR, ES, IT, NL).
  const EXACT_RECONNECT = /^(erneut verbinden|erneut versuchen|wieder verbinden|wiederholen|neu laden|fortsetzen|weiter|live-video fortsetzen|live-ansicht fortsetzen|reconnect|reconnect live view|resume live view|continue live view|continue viewing|restart live view|retry|try again|reload|reconnecter|r[ée]essayer|reprendre|reprendre la vid[ée]o en direct|relancer la vid[ée]o en direct|volver a conectar|reconectar|reintentar|reanudar|reanudar v[ií]deo en directo|riconnetti|riprova|riprendi|riprendi live view|riprendi video in diretta|opnieuw verbinden|opnieuw proberen|hervatten|livebeeld hervatten|live-video hervatten)$/i;

  const POSITIVE = [
    /erneut verbinden/i,
    /erneut versuchen/i,
    /wieder verbinden/i,
    /live.?video.*fortsetzen/i,
    /live.?ansicht.*fortsetzen/i,
    /stelle die verbindung wieder her/i,
    /\breconnect\b/i,
    /reconnect live view/i,
    /resume live view/i,
    /continue live view/i,
    /continue viewing/i,
    /restart live view/i,
    /\bretry\b/i,
    /try again/i,
    /wiederholen/i,
    /neu laden/i,
    /\bfortsetzen\b/i,
    /\breconnecter\b/i,
    /r[ée]essayer/i,
    /reprendre.*vid[ée]o/i,
    /volver a conectar/i,
    /\breconectar\b/i,
    /\breintentar\b/i,
    /reanudar.*v[ií]deo/i,
    /\briconnetti\b/i,
    /\briprova\b/i,
    /riprendi.*(live|video)/i,
    /opnieuw verbinden/i,
    /opnieuw proberen/i,
    /livebeeld hervatten/i
  ];

  const ENDED_OR_INTERRUPTED = /live.?video beendet|live.?video unterbrochen|live.?video angehalten|live.?ansicht beendet|live.?ansicht unterbrochen|live view ended|live view stopped|live view interrupted|live view paused|connection lost|connection interrupted|verbindung.*(verloren|unterbrochen|wieder her)|etwas ist schiefgelaufen|something went wrong|unable to connect|cannot connect|stream ended|vid[ée]o en direct (termin[ée]e|interrompue|en pause)|connexion (perdue|interrompue)|v[ií]deo en directo (finalizado|interrumpido|en pausa)|conexi[oó]n (perdida|interrumpida)|video in diretta (terminato|interrotto|in pausa)|connessione (persa|interrotta)|livebeeld (be[ëe]indigd|onderbroken|gepauzeerd)|verbinding (verbroken|onderbroken)/i;

  const NEGATIVE = [
    /live.?video beenden/i,
    /live.?ansicht beenden/i,
    /live.?videos? starten/i,
    /end live view/i,
    /stop live view/i,
    /start live views?/i,
    /terminer.*vid[ée]o/i,
    /arr[êe]ter.*vid[ée]o/i,
    /d[ée]marrer.*vid[ée]o/i,
    /finalizar.*v[ií]deo/i,
    /detener.*v[ií]deo/i,
    /iniciar.*v[ií]deo/i,
    /termina.*video/i,
    /interrompi.*video/i,
    /avvia.*video/i,
    /livebeeld be[ëe]indigen/i,
    /livebeeld starten/i,
    /\bcancel\b/i,
    /abbrechen/i,
    /annuler/i,
    /cancelar/i,
    /annulla/i,
    /annuleren/i,
    /schließen/i,
    /\bclose\b/i,
    /fermer/i,
    /cerrar/i,
    /chiudi/i,
    /sluiten/i,
    /microphone/i,
    /mikrofon/i,
    /speaker/i,
    /lautsprecher/i,
    /\bmute\b/i,
    /unmute/i,
    /picture.?in.?picture/i,
    /fullscreen/i,
    /vollbild/i,
    /\bsiren\b/i,
    /sirene/i,
    /\bsettings\b/i,
    /einstellungen/i,
    /param[èe]tres/i,
    /configuraci[oó]n/i,
    /impostazioni/i,
    /instellingen/i,
    /\bdownload\b/i,
    /herunterladen/i,
    /\bdelete\b/i,
    /löschen/i
  ];

  const INTERACTIVE_SELECTOR = [
    'button',
    '[role="button"]',
    'a',
    'input[type="button"]',
    'input[type="submit"]',
    '[tabindex="0"]',
    'c2-button',
    '[data-testid*="button" i]'
  ].join(',');

  function recordLog(event, detail = '') {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    state.logs.unshift({time, event, detail: String(detail || '').slice(0, 120)});
    if (state.logs.length > CONFIG.maxLogEntries) {
      state.logs.length = CONFIG.maxLogEntries;
    }
    if (CONFIG.debug) {
      console.debug(`[LiveKeep v${CONFIG.version}] ${event}`, detail);
    }
  }

  function normalize(value) {
    return String(value || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  // ---------------------------------------------------------------------------
  // Shadow DOM traversal & element inspection utilities
  // ---------------------------------------------------------------------------

  function getShadowRoot(el) {
    if (!el) return null;
    try {
      return el.shadowRoot || chrome.dom?.openOrClosedShadowRoot?.(el) || null;
    } catch (_) {
      return null;
    }
  }

  /** Recursively collects document and nested open/closed Shadow DOM roots. */
  function collectRoots(start = document) {
    const roots = [];
    const visited = new Set();

    function visit(root) {
      if (!root || visited.has(root) || !root.querySelectorAll) return;
      visited.add(root);
      roots.push(root);

      let all = [];
      try { all = root.querySelectorAll('*'); } catch (_) {}
      for (const el of all) {
        const shadow = getShadowRoot(el);
        if (shadow) visit(shadow);
      }
    }

    visit(start);
    return roots;
  }

  function queryAcrossRoots(selector, roots) {
    const out = [];
    const seen = new Set();
    for (const root of roots) {
      let nodes = [];
      try { nodes = root.querySelectorAll(selector); } catch (_) {}
      for (const node of nodes) {
        if (!seen.has(node)) {
          seen.add(node);
          out.push(node);
        }
      }
    }
    return out;
  }

  function querySelectorDeep(rootEl, selector) {
    if (!rootEl) return null;
    const subRoots = collectRoots(rootEl);
    const rootShadow = getShadowRoot(rootEl);
    if (rootShadow) {
      for (const sr of collectRoots(rootShadow)) {
        if (!subRoots.includes(sr)) subRoots.push(sr);
      }
    }
    for (const r of subRoots) {
      try {
        const match = r.querySelector(selector);
        if (match) return match;
      } catch (_) {}
    }
    return null;
  }

  function querySelectorAllDeep(rootEl, selector) {
    if (!rootEl) return [];
    const subRoots = collectRoots(rootEl);
    const rootShadow = getShadowRoot(rootEl);
    if (rootShadow) {
      for (const sr of collectRoots(rootShadow)) {
        if (!subRoots.includes(sr)) subRoots.push(sr);
      }
    }
    return queryAcrossRoots(selector, subRoots);
  }

  function controlText(el) {
    if (!el) return '';
    const attrs = ['aria-label', 'title', 'name', 'value'];
    const values = [el.innerText, el.textContent];
    for (const name of attrs) {
      try { values.push(el.getAttribute?.(name)); } catch (_) {}
    }
    try {
      const rootNode = el.getRootNode?.();
      if (rootNode && rootNode.host && rootNode.host !== el) {
        values.push(rootNode.host.innerText, rootNode.host.textContent);
        for (const name of attrs) {
          values.push(rootNode.host.getAttribute?.(name));
        }
      }
    } catch (_) {}

    const unique = [...new Set(values.map(normalize).filter(Boolean))];
    return unique.join(' ');
  }

  function elementText(el) {
    if (!el) return '';
    const attrs = ['aria-label', 'title', 'data-testid', 'data-test-id', 'data-qa', 'name', 'value'];
    const values = [el.innerText, el.textContent];
    for (const name of attrs) {
      try { values.push(el.getAttribute?.(name)); } catch (_) {}
    }
    return normalize(values.filter(Boolean).join(' '));
  }

  function isDisabled(el) {
    try {
      if (!el) return true;
      if (el.disabled === true) return true;
      if (el.getAttribute?.('aria-disabled') === 'true') return true;
      if (el.hasAttribute?.('disabled')) return true;
      return false;
    } catch (_) {
      return false;
    }
  }

  function isVisibleEnough(el) {
    try {
      if (!el || !el.isConnected) return false;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch (_) {
      return false;
    }
  }

  function isExcludedControl(el) {
    try {
      if (!el) return true;
      const testId = el.getAttribute?.('data-testid');
      if (testId && EXCLUDED_TESTIDS.has(testId)) return true;
      if (el.closest?.('[data-testid="camera-preview-tile"],[data-testid="device-preview-list"]')) return true;
      return false;
    } catch (_) {
      return false;
    }
  }

  function isReconnectText(text) {
    if (!text) return false;
    if (NEGATIVE.some(rx => rx.test(text))) return false;
    return EXACT_RECONNECT.test(text) || POSITIVE.some(rx => rx.test(text));
  }

  function visibleKnownPausedModal(roots) {
    return queryAcrossRoots(RING_UI.pausedModal, roots).find(isVisibleEnough) || null;
  }

  function visibleKnownPausedButton(roots, modal = visibleKnownPausedModal(roots)) {
    if (!modal) return null;
    const direct = querySelectorDeep(modal, RING_UI.pausedButton);
    if (direct && isVisibleEnough(direct) && !isDisabled(direct)) return direct;

    const buttons = querySelectorAllDeep(modal, 'button,[role="button"],c2-button');
    for (const btn of buttons) {
      if (!isVisibleEnough(btn) || isDisabled(btn)) continue;
      const txt = controlText(btn);
      if (isReconnectText(txt)) return btn;
    }
    return null;
  }

  function visibleKnownErrorPanel(roots) {
    return queryAcrossRoots(RING_UI.errorPanel, roots).find(isVisibleEnough) || null;
  }

  function visibleKnownErrorButton(roots, panel = visibleKnownErrorPanel(roots)) {
    if (!panel) return null;
    const direct = querySelectorDeep(panel, RING_UI.errorButton);
    if (direct && isVisibleEnough(direct) && !isDisabled(direct)) return direct;

    const buttons = querySelectorAllDeep(panel, 'button,[role="button"],c2-button');
    for (const btn of buttons) {
      if (!isVisibleEnough(btn) || isDisabled(btn)) continue;
      const txt = controlText(btn);
      if (txt && !NEGATIVE.some(rx => rx.test(txt))) return btn;
    }
    return null;
  }

  function hasLiveViewUrlParam() {
    try {
      const params = new URLSearchParams(window.location.search);
      return params.has('lv_d') || /\/live-?view/i.test(window.location.pathname);
    } catch (_) {
      return false;
    }
  }

  function isLiveViewOpen(roots) {
    if (hasLiveViewUrlParam()) return true;
    if (visibleKnownPausedModal(roots) || visibleKnownErrorPanel(roots)) return true;
    const container = queryAcrossRoots(RING_UI.liveViewContainer, roots).find(isVisibleEnough);
    if (container) return true;
    return false;
  }

  function scoreCandidate(el, text) {
    let score = 0;
    if (EXACT_RECONNECT.test(text)) score += 1200;
    if (/erneut verbinden|erneut versuchen|reconnect/i.test(text)) score += 500;
    if (/fortsetzen|resume|continue|neu laden|reload/i.test(text)) score += 250;
    if (/live.?video|live.?ansicht|live view|verbindung|connection/i.test(text)) score += 80;
    try {
      if (el.tagName === 'BUTTON') score += 400;
      else if (el.matches?.('input[type="button"],input[type="submit"]')) score += 350;
      else if (el.getAttribute?.('role') === 'button') score += 250;
      else if (el.tagName === 'C2-BUTTON') score += 220;
      else if (el.tagName === 'A') score += 150;
      if (!isDisabled(el)) score += 100;
    } catch (_) {}
    return score;
  }

  function findReconnectControl(roots) {
    const nodes = queryAcrossRoots(INTERACTIVE_SELECTOR, roots);
    const matches = [];
    for (const el of nodes) {
      if (!isVisibleEnough(el) || isDisabled(el) || isExcludedControl(el)) continue;
      const text = controlText(el);
      if (!text || NEGATIVE.some(rx => rx.test(text))) continue;
      if (!isReconnectText(text)) continue;
      matches.push({el, score: scoreCandidate(el, text)});
    }
    matches.sort((a, b) => b.score - a.score);
    return matches[0]?.el || null;
  }

  function resolvedClickTarget(el) {
    if (!el) return null;
    try {
      if (el.tagName === 'BUTTON' || el.matches?.('input[type="button"],input[type="submit"],a')) {
        return el;
      }
    } catch (_) {}

    const shadow = getShadowRoot(el);
    if (shadow) {
      const innerShadowBtn = querySelectorAllDeep(shadow, 'button,[role="button"],input[type="button"],input[type="submit"],a')
        .find(node => isVisibleEnough(node) && !isDisabled(node));
      if (innerShadowBtn) return innerShadowBtn;
    }

    const nested = querySelectorAllDeep(el, 'button,[role="button"],input[type="button"],input[type="submit"],a')
      .find(node => node !== el && isVisibleEnough(node) && !isDisabled(node));
    if (nested) return nested;

    return el;
  }

  function deepElementFromPoint(x, y) {
    let current = null;
    try { current = document.elementFromPoint(x, y); } catch (_) { return null; }
    let depth = 0;
    while (current && depth < 8) {
      depth++;
      const shadow = getShadowRoot(current);
      if (!shadow || typeof shadow.elementFromPoint !== 'function') break;
      let inner = null;
      try { inner = shadow.elementFromPoint(x, y); } catch (_) { break; }
      if (!inner || inner === current) break;
      current = inner;
    }
    return current;
  }

  function getSharedLastClickAt() {
    let domStamp = 0;
    try {
      domStamp = Number(document.documentElement?.dataset?.[CLICK_STAMP_ATTR]) || 0;
    } catch (_) {}
    return Math.max(state.lastReconnectAt, domStamp);
  }

  function setSharedLastClickAt(timestamp) {
    state.lastReconnectAt = timestamp;
    try {
      if (document.documentElement) {
        document.documentElement.dataset[CLICK_STAMP_ATTR] = String(timestamp);
      }
    } catch (_) {}
  }

  function rateLimitAllows() {
    const now = Date.now();
    state.clickTimes = state.clickTimes.filter(t => now - t < 60000);
    return state.clickTimes.length < CONFIG.maxClicksPerMinute;
  }

  function activateControlLocal(target) {
    if (!target || !isVisibleEnough(target) || isDisabled(target)) return false;

    try { target.scrollIntoView({block: 'center', inline: 'center'}); } catch (_) {}
    try { target.focus({preventScroll: true}); } catch (_) {}

    try {
      const r = target.getBoundingClientRect();
      const x = r.left + Math.max(1, r.width / 2);
      const y = r.top + Math.max(1, r.height / 2);
      const hit = deepElementFromPoint(x, y);
      const dispatchTarget = hit && (hit === target || target.contains?.(hit)) ? hit : target;
      const common = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        detail: 1,
        clientX: x,
        clientY: y,
        screenX: x,
        screenY: y,
        button: 0,
        buttons: 1
      };

      if (window.PointerEvent) {
        dispatchTarget.dispatchEvent(new PointerEvent('pointerdown', {...common, pointerId: 1, pointerType: 'mouse', isPrimary: true}));
      }
      dispatchTarget.dispatchEvent(new MouseEvent('mousedown', common));
      if (window.PointerEvent) {
        dispatchTarget.dispatchEvent(new PointerEvent('pointerup', {...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true}));
      }
      dispatchTarget.dispatchEvent(new MouseEvent('mouseup', {...common, buttons: 0}));
      dispatchTarget.dispatchEvent(new MouseEvent('click', {...common, buttons: 0}));
      return true;
    } catch (_) {
      try {
        target.click();
        return true;
      } catch (_) {
        return false;
      }
    }
  }

  function createClickToken() {
    return `lk-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  }

  function activateControl(el, reason, text, attemptNumber) {
    const target = resolvedClickTarget(el);
    if (!target || !isVisibleEnough(target) || isDisabled(target)) return false;

    const token = createClickToken();
    const strategy = attemptNumber === 2 ? 'dom-only' : 'react-first';

    try {
      target.setAttribute(CLICK_TOKEN_ATTR, token);
    } catch (_) {
      const ok = activateControlLocal(target);
      if (ok) recordLog('Reconnect clicked', `${reason} [local] -> "${text || target.tagName}"`);
      return ok;
    }

    // Request MAIN-world click execution via service worker so React __reactProps$
    // and coordinate MouseEvents execute directly inside Ring's page world.
    try {
      chrome.runtime.sendMessage(
        {type: 'main-world-click', token, strategy},
        response => {
          const runtimeErr = chrome.runtime.lastError;
          try { target.removeAttribute(CLICK_TOKEN_ATTR); } catch (_) {}

          if (!runtimeErr && response && response.clicked === true) {
            recordLog('Reconnect clicked', `${reason} [${response.method || 'main'}] -> "${text || target.tagName}"`);
            return;
          }

          const fallbackOk = activateControlLocal(target);
          if (fallbackOk) {
            recordLog('Reconnect clicked', `${reason} [local-fallback] -> "${text || target.tagName}"`);
          } else {
            recordLog('Click failed', `${reason} (${text || target.tagName})`);
          }
        }
      );
      return true;
    } catch (_) {
      try { target.removeAttribute(CLICK_TOKEN_ATTR); } catch (_) {}
      const fallbackOk = activateControlLocal(target);
      if (fallbackOk) {
        recordLog('Reconnect clicked', `${reason} [local-fallback] -> "${text || target.tagName}"`);
      }
      return fallbackOk;
    }
  }

  // ---------------------------------------------------------------------------
  // Video playback health tracking & recovery orchestration
  // ---------------------------------------------------------------------------

  function videos(roots) {
    return queryAcrossRoots('video', roots);
  }

  /** Tracks playback progress of a <video> element to detect frozen or stalled streams. */
  function updateVideoState(video) {
    const now = Date.now();
    let info = state.videoState.get(video);
    if (!info) {
      info = {lastTime: Number(video.currentTime) || 0, lastMovementAt: now, lastPlayingAt: 0, hooked: false};
    }

    if (!info.hooked) {
      info.hooked = true;
      const mark = () => {
        const current = state.videoState.get(video) || info;
        current.lastPlayingAt = Date.now();
        state.videoState.set(video, current);
      };
      for (const evt of ['playing', 'timeupdate', 'loadeddata', 'canplay']) {
        try { video.addEventListener(evt, mark, {passive: true}); } catch (_) {}
      }
    }

    const t = Number(video.currentTime);
    if (Number.isFinite(t) && Math.abs(t - info.lastTime) > 0.02) {
      info.lastTime = t;
      info.lastMovementAt = now;
      info.lastPlayingAt = now;
    }
    state.videoState.set(video, info);
    return info;
  }

  function inspectVideos(roots) {
    const now = Date.now();
    const list = videos(roots);
    let anyActive = false;
    let anyPausedWithSource = false;
    let anyStalled = false;
    let anyEmptyVideo = false;
    let pausedVideoCandidate = null;

    for (const video of list) {
      try {
        const hasSource = !!(video.srcObject || video.currentSrc || video.src);
        const info = updateVideoState(video);

        if (!hasSource) {
          anyEmptyVideo = true;
          continue;
        }

        const active = !video.ended && !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          (now - Math.max(info.lastMovementAt, info.lastPlayingAt) < 4500);

        if (active) {
          anyActive = true;
        } else if (!video.ended && video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
          anyPausedWithSource = true;
          pausedVideoCandidate = video;
        } else if (video.ended || now - Math.max(info.lastMovementAt, info.lastPlayingAt) >= CONFIG.stallAfterMs) {
          anyStalled = true;
        }
      } catch (_) {}
    }

    return {
      count: list.length,
      anyActive,
      anyPausedWithSource,
      pausedVideoCandidate,
      anyStalled,
      anyEmptyVideo
    };
  }

  function pageShowsEndedState(roots) {
    if (visibleKnownErrorPanel(roots) || visibleKnownPausedModal(roots)) return true;
    for (const root of roots) {
      let text = '';
      try { text = normalize(root.innerText || root.textContent || ''); } catch (_) {}
      if (ENDED_OR_INTERRUPTED.test(text)) return true;
    }
    return false;
  }

  function maybeReloadOnPersistentFreeze(reason) {
    if (!state.settings.autoReloadOnFreeze) return false;
    if (window !== window.top) return false;

    const now = Date.now();
    let lastReload = 0;
    try {
      lastReload = Number(sessionStorage.getItem(RELOAD_STORAGE_KEY)) || 0;
    } catch (_) {}

    if (now - lastReload < CONFIG.reloadCooldownMs) return false;

    try {
      sessionStorage.setItem(RELOAD_STORAGE_KEY, String(now));
    } catch (_) {}

    recordLog('Page reloaded', `Recovery escalated (${reason})`);
    location.reload();
    return true;
  }

  function reconnect(reason, explicitControl = null, roots = null) {
    const now = Date.now();
    if (now - getSharedLastClickAt() < CONFIG.reconnectCooldownMs) return false;
    if (!rateLimitAllows()) {
      recordLog('Rate limit active', 'Waiting for next window');
      return false;
    }

    const activeRoots = roots || collectRoots();
    const el = explicitControl || findReconnectControl(activeRoots);
    if (!el || isExcludedControl(el)) return false;

    const text = controlText(el) || elementText(el);
    if (NEGATIVE.some(rx => rx.test(text))) return false;

    setSharedLastClickAt(now);
    state.clickTimes.push(now);
    state.failedClickCount += 1;

    const initiated = activateControl(el, reason, text, state.failedClickCount);
    if (!initiated) {
      recordLog('Click failed', `${reason} (${text || el.tagName})`);
      return false;
    }

    return true;
  }

  function handleKnownRingRecoveryState(reason, roots) {
    const pausedModal = visibleKnownPausedModal(roots);
    const errorPanel = visibleKnownErrorPanel(roots);

    // If the global reconnect modal stays open even after repeated clicks,
    // try the underlying video-error button once before escalating to reload.
    if (pausedModal && errorPanel && state.failedClickCount >= 2) {
      const errorBtn = visibleKnownErrorButton(roots, errorPanel);
      if (errorBtn) {
        return {
          detected: true,
          clicked: reconnect(`error-panel-fallback:${reason}`, errorBtn, roots)
        };
      }
    }

    // Priority 1: Global reconnect modal sits on top with backdrop.
    if (pausedModal) {
      const button = visibleKnownPausedButton(roots, pausedModal);
      if (button) {
        return {
          detected: true,
          clicked: reconnect(`paused-modal:${reason}`, button, roots)
        };
      }
      return {detected: true, clicked: false};
    }

    // Priority 2: Any Ring live-view error modal (live_view_has_ended, client_inactive, etc.).
    if (errorPanel) {
      const button = visibleKnownErrorButton(roots, errorPanel);
      if (button) {
        return {
          detected: true,
          clicked: reconnect(`error-panel:${reason}`, button, roots)
        };
      }
      recordLog('Error panel detected', 'Button not active yet');
      return {detected: true, clicked: false};
    }

    return {detected: false, clicked: false};
  }

  function getCurrentCameraParams() {
    try {
      const params = new URLSearchParams(window.location.search);
      return {
        cameraId: String(params.get('lv_d') || '').trim(),
        locationId: String(params.get('l') || '').trim()
      };
    } catch (_) {
      return {cameraId: '', locationId: ''};
    }
  }

  function isTrustedRingOrigin(originStr) {
    try {
      const parsed = new URL(originStr);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false;
      const host = parsed.hostname.toLowerCase();
      return host === 'ring.com' || host.endsWith('.ring.com');
    } catch (_) {
      return false;
    }
  }

  function buildCameraUrl(cameraId, locationId) {
    const cleanId = String(cameraId || '').trim();
    if (!cleanId || !/^[a-zA-Z0-9_-]{1,64}$/.test(cleanId)) return '';
    const origin = isTrustedRingOrigin(window.location.origin)
      ? window.location.origin
      : 'https://account.ring.com';
    const params = new URLSearchParams();
    const cleanLoc = String(locationId || '').trim();
    if (cleanLoc && /^[a-zA-Z0-9_-]{1,64}$/.test(cleanLoc)) params.set('l', cleanLoc);
    params.set('lv_d', cleanId);
    return `${origin}/account/dashboard?${params.toString()}`;
  }

  function readActiveCameraLabel(roots, fallbackId) {
    const selectors = [
      '[data-testid="lv-cam__name"]',
      '[data-testid="lv-header__camera-name"]',
      '[data-testid="camera-preview-tile__heading-title"]'
    ];
    for (const sel of selectors) {
      const el = queryAcrossRoots(sel, roots).find(node => isVisibleEnough(node) && (node.innerText || node.textContent));
      if (el) {
        const label = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (label) return label.slice(0, 80);
      }
    }
    return fallbackId ? `Camera ${fallbackId}` : 'Ring Live View';
  }

  // ---------------------------------------------------------------------------
  // Local camera discovery, media control bridging, and inline preview capture
  // ---------------------------------------------------------------------------

  // Cache parsed __NEXT_DATA__ camera metadata so 250ms preview polling avoids re-parsing JSON.
  let cachedNextDataRaw = '';
  let cachedNextDataItems = null;

  function readCachedNextDataCameras() {
    if (window !== window.top) return null;
    try {
      const nextScript = document.getElementById('__NEXT_DATA__');
      const raw = nextScript?.textContent || '';
      if (!raw) return null;
      if (raw === cachedNextDataRaw && Array.isArray(cachedNextDataItems)) {
        return cachedNextDataItems;
      }
      const parsed = JSON.parse(raw);
      const rawCameras = parsed?.props?.pageProps?.allDevices?.cameras;
      if (Array.isArray(rawCameras)) {
        cachedNextDataRaw = raw;
        cachedNextDataItems = rawCameras;
        return rawCameras;
      }
    } catch (_) {}
    return null;
  }

  function discoverCameras(roots, vidInfo) {
    const byId = new Map();
    const current = getCurrentCameraParams();
    let authoritative = false;

    // 1. Read Ring's already-loaded page bootstrap data strictly read-only (100% local, zero network requests).
    const rawCameras = readCachedNextDataCameras();
    if (Array.isArray(rawCameras)) {
      authoritative = true;
      for (const item of rawCameras) {
        if (!item || item.deactivated_at) continue;
        const id = item.id != null ? String(item.id).trim() : '';
        if (!id) continue;
        const locationId = item.location_id ? String(item.location_id).trim() : current.locationId;
        const name = String(item.description || item.name || '').replace(/\s+/g, ' ').trim() || `Camera ${id}`;
        const url = buildCameraUrl(id, locationId);
        if (!url) continue;
        byId.set(id, {
          id,
          name: name.slice(0, 80),
          locationId,
          url,
          isOpen: id === current.cameraId,
          isLive: id === current.cameraId && Boolean(vidInfo?.anyActive)
        });
      }
    }

    // 2. Always ensure the currently opened ?lv_d= camera is represented even if __NEXT_DATA__ is absent.
    if (current.cameraId) {
      const existing = byId.get(current.cameraId);
      if (existing) {
        existing.isOpen = true;
        existing.isLive = Boolean(vidInfo?.anyActive);
      } else {
        const url = buildCameraUrl(current.cameraId, current.locationId);
        if (url) {
          byId.set(current.cameraId, {
            id: current.cameraId,
            name: readActiveCameraLabel(roots, current.cameraId),
            locationId: current.locationId,
            url,
            isOpen: true,
            isLive: Boolean(vidInfo?.anyActive)
          });
        }
      }
    }

    return {
      cameras: [...byId.values()],
      authoritative
    };
  }

  function readMediaControls(roots = collectRoots()) {
    const soundBtn = queryAcrossRoots(RING_UI.soundButton, roots).find(el => el && el.isConnected) || null;
    const micBtn = queryAcrossRoots(RING_UI.micButton, roots).find(el => el && el.isConnected) || null;
    return {
      soundAvailable: Boolean(soundBtn && !isDisabled(soundBtn)),
      soundOn: soundBtn?.getAttribute?.('aria-pressed') === 'true',
      micAvailable: Boolean(micBtn && !isDisabled(micBtn)),
      micOn: micBtn?.getAttribute?.('aria-pressed') === 'true'
    };
  }

  function clickMediaButton(btn, actionLabel) {
    if (!btn || !btn.isConnected || isDisabled(btn)) return false;
    const token = createClickToken();
    try {
      btn.setAttribute(CLICK_TOKEN_ATTR, token);
      chrome.runtime.sendMessage(
        {type: 'main-world-click', token, strategy: 'react-first'},
        response => {
          const err = chrome.runtime.lastError;
          try { btn.removeAttribute(CLICK_TOKEN_ATTR); } catch (_) {}
          if (!err && response?.clicked === true) {
            recordLog(actionLabel, `via ${response.method || 'main'}`);
            return;
          }
          if (activateControlLocal(btn)) {
            recordLog(actionLabel, 'via local fallback');
          }
        }
      );
      return true;
    } catch (_) {
      try { btn.removeAttribute(CLICK_TOKEN_ATTR); } catch (_) {}
      return activateControlLocal(btn);
    }
  }

  function applyMediaControls({sound, mic}, roots = collectRoots()) {
    const micBtn = queryAcrossRoots(RING_UI.micButton, roots).find(el => el && el.isConnected) || null;
    const currentMicOn = micBtn ? micBtn.getAttribute?.('aria-pressed') === 'true' : false;

    if (typeof mic === 'boolean' && micBtn && !isDisabled(micBtn)) {
      if (currentMicOn !== mic) {
        clickMediaButton(micBtn, mic ? 'Microphone enabled' : 'Microphone muted');
      }
    }

    // Hard audio rule: whenever the microphone is ON, Sound MUST also be ON.
    // Sound can only be muted individually once the microphone is OFF.
    const effectiveMicOn = typeof mic === 'boolean' ? mic : currentMicOn;
    const effectiveSound = effectiveMicOn ? true : sound;

    if (typeof effectiveSound === 'boolean') {
      const soundBtn = queryAcrossRoots(RING_UI.soundButton, roots).find(el => el && el.isConnected) || null;
      if (soundBtn && !isDisabled(soundBtn)) {
        const currentSoundOn = soundBtn.getAttribute?.('aria-pressed') === 'true';
        if (currentSoundOn !== effectiveSound) {
          clickMediaButton(soundBtn, effectiveSound ? 'Audio enabled' : 'Audio muted');
        }
      }
      if (!effectiveSound) {
        for (const mediaEl of queryAcrossRoots('video,audio', roots)) {
          try { mediaEl.muted = true; } catch (_) {}
        }
      } else {
        for (const mediaEl of queryAcrossRoots('video,audio', roots)) {
          try { mediaEl.muted = false; } catch (_) {}
        }
      }
    }

    return readMediaControls(roots);
  }

  const AUTH_PATH_RX = /(?:^|\/)(?:login|signin|sign-in|verify|reauth|challenge|two-factor|mfa|oauth|authorize)(?:\/|$)/i;
  const TILE_SKIP_RX = /\b(?:settings?|einstellungen?|gear|menu|menü|more|mehr|history|verlauf|events?|ereignisse?|snooze|schlummer|delete|löschen|remove|entfernen|share|teilen|options?|optionen?)\b/i;

  function isAuthPromptVisible(roots = collectRoots()) {
    try {
      const host = String(window.location.hostname || '').toLowerCase();
      if (host === 'auth.ring.com' || host.startsWith('auth.')) return true;
      if (AUTH_PATH_RX.test(String(window.location.pathname || ''))) return true;
    } catch (_) {}

    for (const input of queryAcrossRoots('input[type="password"]', roots)) {
      if (isVisibleEnough(input)) return true;
    }
    return false;
  }

  /**
   * Finds the primary clickable trigger inside a matched Ring dashboard camera tile.
   * Deliberately allows camera-preview-tile__tile-action (excluded from auto-reconnect,
   * but the exact button that opens a single camera on Ring's dashboard) while skipping
   * settings, snooze, history, delete, and the "Start all live views" button.
   */
  function findClickableTriggerInsideTile(tile) {
    if (!tile || !tile.isConnected) return null;
    const isSafeTileTarget = el => {
      if (!el || !el.isConnected || isDisabled(el) || !isVisibleEnough(el)) return false;
      const testId = el.getAttribute?.('data-testid') || '';
      if (testId === 'device-preview-list__start-live-views-button') return false;
      const meta = normalize(
        [
          testId,
          el.getAttribute?.('aria-label') || '',
          el.getAttribute?.('title') || '',
          el.innerText || el.textContent || ''
        ].join(' ')
      );
      if (TILE_SKIP_RX.test(meta)) return false;
      return true;
    };

    const preferredSelectors = [
      'a[href*="lv_d="]',
      '[data-testid="camera-preview-tile__tile-action"]',
      '[data-testid*="live-view" i]',
      '[data-testid*="preview-image" i]',
      '[data-testid*="snapshot" i]',
      '[data-testid*="thumbnail" i]',
      '[data-testid*="video" i]',
      '[data-testid*="play" i]',
      'button',
      '[role="button"]',
      'a[href]',
      'img'
    ];

    for (const sel of preferredSelectors) {
      let matches = [];
      try { matches = Array.from(tile.querySelectorAll(sel)); } catch (_) {}
      const found = matches.find(isSafeTileTarget);
      if (found) return found;
    }
    return isSafeTileTarget(tile) ? tile : null;
  }

  function openCameraTileOnDashboard({cameraId, cameraName}, roots = collectRoots()) {
    if (window !== window.top) return {opened: false, reason: 'not-top-frame'};
    if (isAuthPromptVisible(roots)) return {opened: false, authRequired: true};

    const cleanId = String(cameraId || '').trim();
    const cleanName = normalize(cameraName || '');
    const current = getCurrentCameraParams();
    if (cleanId && current.cameraId === cleanId && isLiveViewOpen(roots)) {
      return {opened: true, reason: 'already-open'};
    }

    let chosenTarget = null;

    // 1. Direct link pointing to ?lv_d=<cameraId>
    if (cleanId && /^[a-zA-Z0-9_-]{1,64}$/.test(cleanId)) {
      for (const link of queryAcrossRoots('a[href*="lv_d="]', roots)) {
        if (!isVisibleEnough(link) || isDisabled(link)) continue;
        try {
          const parsed = new URL(link.getAttribute('href') || '', window.location.origin);
          if (parsed.searchParams.get('lv_d') === cleanId) {
            chosenTarget = link;
            break;
          }
        } catch (_) {}
      }
    }

    // 2. Tile element carrying the camera ID in data-* or id attributes
    if (!chosenTarget && cleanId && /^[a-zA-Z0-9_-]{1,64}$/.test(cleanId)) {
      const idSel = `[data-device-id="${cleanId}"],[data-camera-id="${cleanId}"],[data-testid*="${cleanId}"]`;
      const tileById = queryAcrossRoots(idSel, roots).find(el =>
        isVisibleEnough(el) && el.getAttribute?.('data-testid') !== 'device-preview-list__start-live-views-button'
      );
      if (tileById) {
        chosenTarget = findClickableTriggerInsideTile(tileById);
      }
    }

    // 3. Camera preview tile matched by camera name heading
    if (!chosenTarget && cleanName) {
      const headingSelectors = [
        '[data-testid="camera-preview-tile__heading-title"]',
        '[data-testid*="camera-name" i]',
        '[data-testid*="device-name" i]',
        'h2',
        'h3',
        'h4'
      ].join(',');

      for (const heading of queryAcrossRoots(headingSelectors, roots)) {
        if (!isVisibleEnough(heading)) continue;
        const text = normalize(heading.innerText || heading.textContent || '');
        if (!text || text !== cleanName) continue;
        const tile = heading.closest?.(
          '[data-testid*="camera-preview-tile"],[data-testid*="device-preview"],[data-testid*="camera-card"],[data-testid*="device-card"],[data-testid*="preview-tile"],article,li'
        ) || heading.parentElement;
        const trigger = findClickableTriggerInsideTile(tile);
        if (trigger) {
          chosenTarget = trigger;
          break;
        }
      }
    }

    // 4. Single-camera dashboard fallback
    if (!chosenTarget) {
      const tiles = queryAcrossRoots(
        '[data-testid="camera-preview-tile"],[data-testid^="camera-preview-tile__container"],[data-testid*="device-preview-tile"]',
        roots
      ).filter(el => isVisibleEnough(el));
      if (tiles.length === 1) {
        chosenTarget = findClickableTriggerInsideTile(tiles[0]);
      }
    }

    if (!chosenTarget) {
      return {opened: false, reason: 'tiles-loading'};
    }

    const clicked = clickMediaButton(chosenTarget, `Opened ${cameraName || cleanId || 'camera'} from dashboard`);
    return {opened: Boolean(clicked), reason: clicked ? 'tile-clicked' : 'click-failed'};
  }

  function isTrustedRingUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length > 2048) return false;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false;
      const host = parsed.hostname.toLowerCase();
      return host === 'ring.com' || host.endsWith('.ring.com');
    } catch (_) {
      return false;
    }
  }

  function navigateCameraUrl(rawUrl) {
    if (window !== window.top) return {navigated: false, reason: 'not-top-frame'};
    if (isAuthPromptVisible(collectRoots())) return {navigated: false, authRequired: true};
    try {
      const candidateUrl = String(rawUrl || '');
      if (!isTrustedRingUrl(candidateUrl)) return {navigated: false, reason: 'untrusted-origin'};
      window.location.assign(new URL(candidateUrl).toString());
      return {navigated: true};
    } catch (_) {
      return {navigated: false, reason: 'invalid-url'};
    }
  }

  // Reused offscreen canvas for 480x270 JPEG preview encoding (avoids per-frame DOM allocations).
  let sharedPreviewCanvas = null;
  let sharedPreviewCtx = null;
  let lastPreviewPlayNudgeAt = 0;

  /** Captures a single local 480x270 JPEG frame from the active Ring <video> element. */
  function captureLocalVideoPreview(roots = collectRoots(), targetCameraId = '', allowAnyCamera = false) {
    if (isAuthPromptVisible(roots)) {
      return {authRequired: true};
    }
    const current = getCurrentCameraParams();
    const cleanTarget = String(targetCameraId || '').trim();
    if (!allowAnyCamera && cleanTarget && current.cameraId && current.cameraId !== cleanTarget) {
      return null;
    }

    const list = videos(roots);
    let candidate = null;
    let candidateScore = -1;
    let fallbackCandidate = null;
    let fallbackScore = -1;

    for (const video of list) {
      try {
        const hasDims = video.videoWidth > 0 && video.videoHeight > 0;
        const hasSrc = !!(video.srcObject || video.currentSrc || video.src);
        if (!hasDims || !hasSrc || video.ended || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) continue;

        // Prioritize real WebRTC live streams (srcObject) and larger video dimensions over auxiliary clips.
        const areaScore = Math.min(video.videoWidth * video.videoHeight, 4000000);
        const score = (video.srcObject ? 10000000 : 0) + areaScore;

        if (!video.paused) {
          if (score > candidateScore) {
            candidate = video;
            candidateScore = score;
          }
        } else if (score > fallbackScore) {
          fallbackCandidate = video;
          fallbackScore = score;
        }
      } catch (_) {}
    }

    if (!candidate && fallbackCandidate) {
      candidate = fallbackCandidate;
      const now = Date.now();
      if (candidate.paused && now - lastPreviewPlayNudgeAt > 2000) {
        lastPreviewPlayNudgeAt = now;
        try { candidate.play().catch(() => {}); } catch (_) {}
      }
    }

    if (!candidate) return null;

    try {
      const width = 480;
      const height = 270;
      if (!sharedPreviewCanvas) {
        sharedPreviewCanvas = document.createElement('canvas');
        sharedPreviewCanvas.width = width;
        sharedPreviewCanvas.height = height;
        sharedPreviewCtx = sharedPreviewCanvas.getContext('2d');
      }
      const ctx = sharedPreviewCtx;
      if (!ctx) return null;

      ctx.fillStyle = '#050811';
      ctx.fillRect(0, 0, width, height);

      const srcW = candidate.videoWidth;
      const srcH = candidate.videoHeight;
      const scale = Math.min(width / srcW, height / srcH);
      const drawW = Math.round(srcW * scale);
      const drawH = Math.round(srcH * scale);
      const offsetX = Math.round((width - drawW) / 2);
      const offsetY = Math.round((height - drawH) / 2);
      ctx.drawImage(candidate, offsetX, offsetY, drawW, drawH);

      const dataUrl = sharedPreviewCanvas.toDataURL('image/jpeg', 0.78);
      if (!dataUrl || !dataUrl.startsWith('data:image/')) return null;

      const vidInfo = inspectVideos(roots);
      const {cameras} = discoverCameras(roots, vidInfo);
      const activeCam = cameras.find(c => c.id === current.cameraId) || cameras.find(c => c.isLive) || cameras[0] || null;
      const cameraName = activeCam?.name || readActiveCameraLabel(roots, current.cameraId);

      return {
        dataUrl,
        cameraId: activeCam?.id || current.cameraId || '',
        cameraName,
        camera: activeCam,
        media: readMediaControls(roots)
      };
    } catch (_) {
      return null;
    }
  }

  function cameraOpenStatus(roots = collectRoots()) {
    const vidInfo = inspectVideos(roots);
    const authRequired = !vidInfo.anyActive && isAuthPromptVisible(roots);
    const liveViewOpen = !authRequired && isLiveViewOpen(roots);
    const reconnectVisible = !authRequired && !!(
      visibleKnownPausedButton(roots) ||
      visibleKnownErrorButton(roots) ||
      (liveViewOpen && findReconnectControl(roots))
    );
    const current = getCurrentCameraParams();
    const discovered = discoverCameras(roots, vidInfo);
    return {
      version: CONFIG.version,
      isTopFrame: window === window.top,
      cameraOpen: vidInfo.anyActive || vidInfo.anyPausedWithSource || reconnectVisible || liveViewOpen || state.liveSeen,
      streamRunning: vidInfo.anyActive,
      reconnectVisible,
      endedState: !authRequired && pageShowsEndedState(roots),
      authRequired,
      lastClickAt: getSharedLastClickAt(),
      activeCameraId: current.cameraId,
      cameras: discovered.cameras,
      camerasAuthoritative: discovered.authoritative,
      media: readMediaControls(roots),
      logs: state.logs.slice(0, 8)
    };
  }

  function reportBadgeState(nextState) {
    // Only top frame reports idle/paused to avoid nested iframes clearing an active badge.
    if (window !== window.top && nextState !== 'live' && nextState !== 'recovering') return;
    if (state.lastReportedBadge === nextState) return;
    state.lastReportedBadge = nextState;
    try {
      chrome.runtime.sendMessage({type: 'badge-update', state: nextState}).catch(() => {});
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // Main watchdog scan loop, settings sync, and runtime message bridge
  // ---------------------------------------------------------------------------

  /** Inspects the current Ring page state, triggers reconnects if needed, and updates the badge. */
  function scan(reason = 'interval') {
    if (!state.settings.enabled) {
      reportBadgeState('paused');
      return false;
    }

    const now = Date.now();
    const roots = collectRoots();
    if (isAuthPromptVisible(roots)) {
      reportBadgeState('idle');
      return false;
    }
    const vidInfo = inspectVideos(roots);
    const liveViewOpen = isLiveViewOpen(roots);

    // 1. Active running video stream resets all recovery & freeze counters.
    if (vidInfo.anyActive) {
      state.liveSeen = true;
      state.streamDeadSince = 0;
      state.failedClickCount = 0;
      reportBadgeState('live');

      // Keep Ring's on-page speaker button synced with the user's saved Sound ON / Muted preference,
      // while NEVER muting sound if the microphone is currently active.
      if (now - state.lastMediaToggleAt > 4000) {
        const media = readMediaControls(roots);
        const desiredSound = media.micOn ? true : state.settings.soundEnabled;
        if (media.soundAvailable && media.soundOn !== desiredSound) {
          state.lastMediaToggleAt = now;
          applyMediaControls({sound: desiredSound}, roots);
        }
      }
      return false;
    }

    // If user closed Live View and returned to the idle Dashboard, reset state and stay idle.
    if (!liveViewOpen && !vidInfo.anyPausedWithSource) {
      state.liveSeen = false;
      state.streamDeadSince = 0;
      state.failedClickCount = 0;
      reportBadgeState('idle');
      return false;
    }

    reportBadgeState('recovering');

    // Live View is open, but no active stream is playing: track dead-stream duration
    // continuously (even while a reconnect modal is visible).
    if (!state.streamDeadSince) {
      state.streamDeadSince = now;
    }

    // 2. Escalate to page reload if repeated clicks failed to dismiss the recovery state
    // (e.g., Ring WebRTC signaling expired after 15m or modal ignores clicks).
    if (
      state.failedClickCount >= CONFIG.maxFailedClicksBeforeReload &&
      now - getSharedLastClickAt() >= CONFIG.reconnectCooldownMs
    ) {
      if (maybeReloadOnPersistentFreeze(`unresponsive-after-${state.failedClickCount}-clicks`)) {
        return true;
      }
    }

    // 3. Authoritative Ring recovery panels (paused modal first, then any live-view__error-modal__*).
    const knownRecovery = handleKnownRingRecoveryState(reason, roots);
    if (knownRecovery.clicked) {
      return true;
    }

    // 4. Generic visible Reconnect/Resume button (ONLY when Live View is open or ended text is visible).
    if (!knownRecovery.detected && (liveViewOpen || pageShowsEndedState(roots))) {
      const genericControl = findReconnectControl(roots);
      if (genericControl) {
        if (reconnect(`button:${reason}`, genericControl, roots)) {
          return true;
        }
      }
    }

    // 5. Background autoplay pause recovery (video has active srcObject, not ended, just paused).
    if (vidInfo.anyPausedWithSource && vidInfo.pausedVideoCandidate) {
      if (now - state.lastUnpauseAt > 6000) {
        state.lastUnpauseAt = now;
        try {
          vidInfo.pausedVideoCandidate.play().then(() => {
            recordLog('Video resumed', 'Autoplay pause cleared');
          }).catch(() => {});
        } catch (_) {}
      }
    }

    // 6. Persistent freeze fallback: Live View open with stalled video, empty <video>,
    // missing video, or stuck modal for >= 45s.
    const looksFrozen = vidInfo.anyStalled || vidInfo.anyEmptyVideo || vidInfo.count === 0 || knownRecovery.detected;
    if (looksFrozen && now - state.streamDeadSince >= CONFIG.reloadStallAfterMs) {
      maybeReloadOnPersistentFreeze(knownRecovery.detected ? `stuck-modal:${reason}` : `freeze:${reason}`);
    }

    return false;
  }

  function scheduleDebouncedScan(reason) {
    if (state.mutationTimer) return;
    state.mutationTimer = setTimeout(() => {
      state.mutationTimer = null;
      scan(reason);
    }, CONFIG.mutationDebounceMs);
  }

  function syncKeepAwakeSetting(enabled) {
    try {
      window.localStorage?.setItem?.(KEEP_AWAKE_STORAGE_KEY, enabled ? 'true' : 'false');
    } catch (_) {}
    try {
      window.dispatchEvent(new CustomEvent(KEEP_AWAKE_EVENT, {detail: {enabled: Boolean(enabled)}}));
    } catch (_) {}
  }

  function applyStoredSettings(stored, fromChange = false) {
    const prevEnabled = state.settings.enabled;
    const enabled = typeof stored?.enabled === 'boolean' ? stored.enabled : true;
    const autoReload = typeof stored?.autoReloadOnFreeze === 'boolean' ? stored.autoReloadOnFreeze : true;
    const keepActive = typeof stored?.keepTabActive === 'boolean' ? stored.keepTabActive : true;
    const soundEnabled = typeof stored?.soundEnabled === 'boolean'
      ? stored.soundEnabled
      : stored?.audioMode === 'always';

    state.settings.enabled = enabled;
    state.settings.autoReloadOnFreeze = autoReload;
    state.settings.keepTabActive = keepActive;
    state.settings.soundEnabled = soundEnabled;
    syncKeepAwakeSetting(enabled && keepActive);

    if (fromChange && prevEnabled !== enabled) {
      recordLog(enabled ? 'Monitoring resumed' : 'Monitoring paused', enabled ? 'Enabled in popup' : 'Paused in popup');
      if (!enabled) {
        reportBadgeState('paused');
      } else {
        state.lastReportedBadge = '';
        scan('resumed');
      }
    }
  }

  function loadSettings() {
    try {
      chrome.storage?.local?.get?.([SETTINGS_KEY], result => {
        applyStoredSettings(result?.[SETTINGS_KEY], false);
      });
      chrome.storage?.onChanged?.addListener?.((changes, area) => {
        if (area !== 'local' || !changes[SETTINGS_KEY]) return;
        applyStoredSettings(changes[SETTINGS_KEY].newValue, true);
      });
    } catch (_) {}
  }

  function observe() {
    loadSettings();

    const startObserver = () => {
      const target = document.documentElement || document;
      try {
        const observer = new MutationObserver(mutations => {
          const relevant = mutations.some(m =>
            m.type === 'childList' ||
            (m.type === 'attributes' && !String(m.attributeName || '').startsWith('data-livekeep'))
          );
          if (relevant) scheduleDebouncedScan('mutation');
        });
        observer.observe(target, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['disabled', 'aria-disabled', 'aria-hidden', 'hidden', 'data-testid']
        });
      } catch (_) {}
    };

    if (document.documentElement) startObserver();
    else document.addEventListener('DOMContentLoaded', startObserver, {once: true});

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) scan('visibilitychange');
    }, true);
    window.addEventListener('focus', () => scan('focus'), true);
    window.addEventListener('pageshow', () => scan('pageshow'), true);
    window.addEventListener('load', () => scan('load'), true);

    setInterval(() => scan('interval'), CONFIG.normalScanMs);
    setTimeout(() => scan('startup'), 500);
    recordLog('Monitoring started', `v${CONFIG.version}`);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    const isTop = window === window.top;

    if (message?.type === 'force-scan') {
      const clicked = scan(`sw:${message.reason || 'force'}`);
      const status = cameraOpenStatus();
      if (!isTop && !clicked && !status.streamRunning && !status.cameraOpen && !status.reconnectVisible) {
        return;
      }
      sendResponse({handled: true, clicked, status});
      return true;
    }

    if (message?.type === 'status-request' && typeof message.requestId === 'string') {
      const status = cameraOpenStatus();
      // Empty helper/about:blank iframes must stay silent so they never prematurely settle status collection.
      if (!isTop && !status.cameraOpen && !status.streamRunning && !status.reconnectVisible && !status.endedState && !status.authRequired) {
        return;
      }
      chrome.runtime.sendMessage({
        type: 'status-report',
        requestId: message.requestId,
        status
      }).catch(() => {});
      return;
    }

    if (message?.type === 'get-status') {
      if (!isTop) return;
      sendResponse(cameraOpenStatus());
      return true;
    }

    if (message?.type === 'capture-preview') {
      const preview = captureLocalVideoPreview(
        collectRoots(),
        message.cameraId || '',
        Boolean(message.allowAnyCamera)
      );
      // Critical MV3 all_frames guard: empty iframes must NOT call sendResponse(null) and win the race
      // over the frame that actually holds the <video> element.
      if (!isTop && !preview?.dataUrl && !preview?.authRequired) {
        return;
      }
      sendResponse(preview);
      return true;
    }

    if (message?.type === 'set-media-controls') {
      const roots = collectRoots();
      if (!isTop) {
        const present = readMediaControls(roots);
        if (!present.soundAvailable && !present.micAvailable) {
          return;
        }
      }
      const media = applyMediaControls(
        {
          sound: typeof message.sound === 'boolean' ? message.sound : undefined,
          mic: typeof message.mic === 'boolean' ? message.mic : undefined
        },
        roots
      );
      sendResponse({ok: true, media});
      return true;
    }

    if (message?.type === 'open-camera-tile') {
      if (!isTop) return;
      sendResponse(
        openCameraTileOnDashboard(
          {cameraId: message.cameraId, cameraName: message.cameraName},
          collectRoots()
        )
      );
      return true;
    }

    if (message?.type === 'navigate-camera-url') {
      if (!isTop) return;
      sendResponse(navigateCameraUrl(message.url));
      return true;
    }
  });

  observe();
})();
