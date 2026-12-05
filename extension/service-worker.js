/**
 * LiveKeep for Ring.com — Manifest V3 Background Service Worker
 *
 * Coordinates Ring.com tab monitoring, toolbar badge state, local camera caching,
 * background tab preparation, MAIN-world click execution, audio/microphone rules,
 * and fast inline preview frame delivery to the extension popup.
 *
 * All processing stays 100% local in the browser — no remote code or external requests.
 */
'use strict';

// Active watchdog alarm identifier and legacy names cleaned up on install/update.
const ALARM = 'livekeep-watchdog-v1.0';
const LEGACY_ALARMS = [
  'livekeep-watchdog-v7.3',
  'livekeep-watchdog-v7.2',
  'livekeep-watchdog-v7.1',
  'livekeep-watchdog-v7.0',
  'livekeep-watchdog-v6.9',
  'livekeep-watchdog-v6.8',
  'livekeep-watchdog-v6.7',
  'livekeep-watchdog-v6.6',
  'livekeep-watchdog-v6.5',
  'livekeep-watchdog-v6.4',
  'livekeep-watchdog',
  'ring-livekeep-watchdog-v6.1.1',
  'ring-livekeep-watchdog-v6',
  'ring-livekeep-watchdog-v6.0.0',
  'ring-livekeep-watchdog-v5'
];
const SETTINGS_KEY = 'livekeepSettings';
const CACHED_CAMERAS_KEY = 'livekeepCachedCameras';
const RING_URLS = ['https://ring.com/*', 'https://*.ring.com/*'];
const CLICK_TOKEN_REGEX = /^lk-\d{10,16}-[a-z0-9]{4,16}$/;
const SAFE_PREVIEW_DATA_URL_REGEX = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_PREVIEW_DATA_URL_LEN = 512000;
const STATUS_WINDOW_MS = 450;
const STATUS_EARLY_SETTLE_MS = 45;
const PREVIEW_CACHE_TTL_MS = 15000;
const STATUS_CACHE_TTL_MS = 15000;
const PENDING_LAUNCH_TTL_MS = 35000;
const PENDING_LAUNCH_RETRY_MS = 700;
const PENDING_LAUNCH_MAX_ATTEMPTS = 10;

// In-memory runtime state (automatically rebuilt on service worker restart).
const pendingStatusRequests = new Map();
const pendingCameraLaunches = new Map();
const tabBadges = new Map();
const activePopupPorts = new Set();
const activeMicTabIds = new Set();
const lastAutoAudioSyncAt = new Map();
let lastManualMediaActionAt = 0;
let lastPreviewCache = null;
let lastStatusCache = null;

/**
 * Targets the top frame (frameId: 0) first to prevent empty helper/about:blank iframes
 * from racing ahead with null responses under all_frames: true. Falls back to tab-wide
 * broadcast only if topFrameOnly is false and frame 0 did not yield an accepted payload.
 */
async function sendTabMessageSmart(tabId, payload, {topFrameOnly = false, accept = null} = {}) {
  try {
    const topRes = await chrome.tabs.sendMessage(tabId, payload, {frameId: 0});
    if (topFrameOnly) return topRes;
    if (typeof accept === 'function' ? accept(topRes) : Boolean(topRes)) {
      return topRes;
    }
  } catch (_) {
    if (topFrameOnly) return null;
  }
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// URL validation, sender privilege checks, and local settings/cache storage
// ---------------------------------------------------------------------------

/** Validates that a URL is a strict HTTPS Ring.com URL without credentials or custom ports. */
function isRingUrl(url) {
  if (typeof url !== 'string' || url.length > 2048) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'ring.com' || host.endsWith('.ring.com');
  } catch (_) {
    return false;
  }
}

function isRingAuthUrl(url) {
  if (!isRingUrl(url)) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host === 'auth.ring.com' || host.startsWith('auth.')) return true;
    return /(?:^|\/)(?:login|signin|sign-in|verify|reauth|challenge|two-factor|mfa|oauth|authorize)(?:\/|$)/i.test(parsed.pathname);
  } catch (_) {
    return false;
  }
}

function buildDashboardUrl(cameraUrl) {
  if (!isRingUrl(cameraUrl)) return 'https://account.ring.com/account/dashboard';
  try {
    const parsed = new URL(cameraUrl);
    const origin = parsed.hostname.toLowerCase() === 'ring.com'
      ? 'https://account.ring.com'
      : parsed.origin;
    const params = new URLSearchParams();
    const loc = String(parsed.searchParams.get('l') || '').trim();
    if (loc && /^[a-zA-Z0-9_-]{1,64}$/.test(loc)) {
      params.set('l', loc);
    }
    const qs = params.toString();
    return `${origin}/account/dashboard${qs ? `?${qs}` : ''}`;
  } catch (_) {
    return 'https://account.ring.com/account/dashboard';
  }
}

function clearPendingLaunch(tabId) {
  const existing = pendingCameraLaunches.get(tabId);
  if (existing?.timerId) {
    clearTimeout(existing.timerId);
  }
  pendingCameraLaunches.delete(tabId);
}

function isSafePreviewDataUrl(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_PREVIEW_DATA_URL_LEN &&
    SAFE_PREVIEW_DATA_URL_REGEX.test(value)
  );
}

function isPopupSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id || sender.tab) return false;
  try {
    const popupPrefix = chrome.runtime.getURL('popup.html');
    return typeof sender.url === 'string' && sender.url.startsWith(popupPrefix);
  } catch (_) {
    return false;
  }
}

function isRingTabSender(sender) {
  return (
    Boolean(sender) &&
    sender.id === chrome.runtime.id &&
    Number.isInteger(sender.tab?.id) &&
    isRingUrl(sender.tab?.url)
  );
}

async function getStoredSettings() {
  try {
    const result = await chrome.storage.local.get([SETTINGS_KEY]);
    const stored = result?.[SETTINGS_KEY] || {};
    return {
      enabled: stored.enabled !== false,
      keepTabActive: stored.keepTabActive !== false,
      autoReloadOnFreeze: stored.autoReloadOnFreeze !== false,
      lastViewedCameraId: typeof stored.lastViewedCameraId === 'string' ? stored.lastViewedCameraId : '',
      soundEnabled: typeof stored.soundEnabled === 'boolean'
        ? stored.soundEnabled
        : stored.audioMode === 'always'
    };
  } catch (_) {
    return {
      enabled: true,
      keepTabActive: true,
      autoReloadOnFreeze: true,
      lastViewedCameraId: '',
      soundEnabled: false
    };
  }
}

async function saveStoredSoundEnabled(soundEnabled) {
  try {
    const current = await getStoredSettings();
    await chrome.storage.local.set({
      [SETTINGS_KEY]: {
        ...current,
        soundEnabled: Boolean(soundEnabled)
      }
    });
  } catch (_) {}
}

async function isExtensionEnabled() {
  const settings = await getStoredSettings();
  return settings.enabled;
}

async function getCachedCameras() {
  try {
    const result = await chrome.storage.local.get([CACHED_CAMERAS_KEY]);
    const list = result?.[CACHED_CAMERAS_KEY];
    if (!Array.isArray(list)) return [];
    return list
      .filter(cam => cam && cam.id && isRingUrl(cam.url))
      .map(cam => ({
        id: String(cam.id),
        name: String(cam.name || `Camera ${cam.id}`).slice(0, 80),
        locationId: String(cam.locationId || ''),
        url: cam.url,
        isOpen: false,
        isLive: false
      }));
  } catch (_) {
    return [];
  }
}

async function saveCachedCameras(cameras, authoritative = false) {
  if (!Array.isArray(cameras)) return;
  try {
    if (authoritative) {
      const fresh = mergeCameras([], cameras).map(cam => ({
        id: cam.id,
        name: cam.name,
        locationId: cam.locationId,
        url: cam.url
      }));
      await chrome.storage.local.set({[CACHED_CAMERAS_KEY]: fresh});
      return;
    }
    if (!cameras.length) return;
    const existing = await getCachedCameras();
    const merged = mergeCameras(existing, cameras).map(cam => ({
      id: cam.id,
      name: cam.name,
      locationId: cam.locationId,
      url: cam.url
    }));
    await chrome.storage.local.set({[CACHED_CAMERAS_KEY]: merged});
  } catch (_) {}
}

async function applyToolbarBadge() {
  try {
    const enabled = await isExtensionEnabled();
    if (!enabled) {
      await chrome.action.setBadgeText({text: 'OFF'});
      await chrome.action.setBadgeBackgroundColor({color: '#64748b'});
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({color: '#f8fafc'});
      }
      return;
    }

    const states = [...tabBadges.values()];
    if (states.includes('recovering')) {
      await chrome.action.setBadgeText({text: '...'});
      await chrome.action.setBadgeBackgroundColor({color: '#eab308'});
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({color: '#1c1917'});
      }
      return;
    }

    if (states.includes('live')) {
      await chrome.action.setBadgeText({text: 'ON'});
      await chrome.action.setBadgeBackgroundColor({color: '#22c55e'});
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({color: '#052e16'});
      }
      return;
    }

    await chrome.action.setBadgeText({text: ''});
  } catch (_) {}
}

async function ensureAlarm() {
  try {
    const existing = await chrome.alarms.get(ALARM);
    if (!existing) chrome.alarms.create(ALARM, {periodInMinutes: 0.5});
  } catch (_) {}
}

async function ringTabs() {
  try {
    return await chrome.tabs.query({url: RING_URLS});
  } catch (_) {
    return [];
  }
}

// Executed inside the Ring.com page MAIN world to invoke React's __reactProps$ onClick
// or dispatch coordinated MouseEvents with real coordinates and detail: 1.
function mainWorldClickByToken(token, strategy) {
  const ATTR = 'data-livekeep-click-token';
  if (typeof token !== 'string' || !/^lk-\d{10,16}-[a-z0-9]{4,16}$/.test(token)) {
    return {clicked: false, reason: 'invalid-token'};
  }
  const safeStrategy = strategy === 'dom-only' ? 'dom-only' : 'react-first';

  function findByToken(root) {
    if (!root || !root.querySelector) return null;
    try {
      const direct = root.querySelector(`[${ATTR}="${token}"]`);
      if (direct) return direct;
    } catch (_) {}

    let all = [];
    try { all = root.querySelectorAll('*'); } catch (_) {}
    for (const el of all) {
      if (el.shadowRoot) {
        const inner = findByToken(el.shadowRoot);
        if (inner) return inner;
      }
    }
    return null;
  }

  const target = findByToken(document);
  if (!target) {
    return {clicked: false, reason: 'token-not-found'};
  }

  try { target.removeAttribute(ATTR); } catch (_) {}
  try { target.scrollIntoView({block: 'center', inline: 'center'}); } catch (_) {}
  try { target.focus({preventScroll: true}); } catch (_) {}

  const rect = target.getBoundingClientRect();
  const x = rect.left + Math.max(1, rect.width / 2);
  const y = rect.top + Math.max(1, rect.height / 2);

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

  function findReactOnClick(startEl) {
    let cur = startEl;
    for (let depth = 0; cur && depth < 5; depth++) {
      const keys = Object.keys(cur);
      const propsKey = keys.find(k => k.startsWith('__reactProps$') || k.startsWith('__reactEventHandlers$'));
      if (propsKey) {
        const props = cur[propsKey];
        if (props && typeof props.onClick === 'function') {
          return {node: cur, onClick: props.onClick};
        }
      }
      cur = cur.parentElement || cur.getRootNode?.()?.host || null;
    }
    return null;
  }

  if (safeStrategy !== 'dom-only') {
    const reactHandler = findReactOnClick(target);
    if (reactHandler) {
      try {
        if (window.PointerEvent) {
          target.dispatchEvent(new PointerEvent('pointerdown', {...common, pointerId: 1, pointerType: 'mouse', isPrimary: true}));
        }
        target.dispatchEvent(new MouseEvent('mousedown', common));
        if (window.PointerEvent) {
          target.dispatchEvent(new PointerEvent('pointerup', {...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true}));
        }
        target.dispatchEvent(new MouseEvent('mouseup', {...common, buttons: 0}));

        const nativeEvt = new MouseEvent('click', {...common, buttons: 0});
        let defaultPrevented = false;
        let propagationStopped = false;
        const syntheticEvt = {
          type: 'click',
          bubbles: true,
          cancelable: true,
          isTrusted: true,
          detail: 1,
          button: 0,
          buttons: 0,
          clientX: x,
          clientY: y,
          screenX: x,
          screenY: y,
          pageX: x + window.scrollX,
          pageY: y + window.scrollY,
          target,
          currentTarget: reactHandler.node,
          nativeEvent: nativeEvt,
          get defaultPrevented() { return defaultPrevented; },
          preventDefault() { defaultPrevented = true; },
          isDefaultPrevented() { return defaultPrevented; },
          stopPropagation() { propagationStopped = true; },
          isPropagationStopped() { return propagationStopped; },
          persist() {}
        };
        reactHandler.onClick(syntheticEvt);
        return {clicked: true, method: 'react-props'};
      } catch (_) {}
    }
  }

  // Coordinated MAIN-world pointer + mouse click event sequence (single click with real coordinates)
  try {
    if (window.PointerEvent) {
      target.dispatchEvent(new PointerEvent('pointerdown', {...common, pointerId: 1, pointerType: 'mouse', isPrimary: true}));
    }
    target.dispatchEvent(new MouseEvent('mousedown', common));
    if (window.PointerEvent) {
      target.dispatchEvent(new PointerEvent('pointerup', {...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true}));
    }
    target.dispatchEvent(new MouseEvent('mouseup', {...common, buttons: 0}));
    target.dispatchEvent(new MouseEvent('click', {...common, buttons: 0}));
    return {clicked: true, method: 'main-dom'};
  } catch (_) {
    try {
      target.click();
      return {clicked: true, method: 'main-native'};
    } catch (_) {
      return {clicked: false, reason: 'main-click-failed'};
    }
  }
}

// Packaged fallback injected ONLY when content.js does not respond in a Ring.com tab.
function emergencyReconnectScan() {
  const COOLDOWN_MS = 5500;
  const STAMP_ATTR = 'livekeepLastClickAt';

  try {
    const last = Number(document.documentElement?.dataset?.[STAMP_ATTR]) || 0;
    if (Date.now() - last < COOLDOWN_MS) {
      return {clicked: false, reason: 'cooldown'};
    }
  } catch (_) {}

  const norm = value => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const exactReconnect = /^(erneut verbinden|erneut versuchen|wieder verbinden|wiederholen|neu laden|fortsetzen|weiter|live-video fortsetzen|live-ansicht fortsetzen|reconnect|reconnect live view|resume live view|continue live view|retry|try again|reload|reconnecter|r[ée]essayer|reprendre|volver a conectar|reconectar|reintentar|reanudar|riconnetti|riprova|riprendi|opnieuw verbinden|opnieuw proberen|hervatten)$/i;
  const reconnectish = /erneut verbinden|erneut versuchen|wieder verbinden|\breconnect\b|\bretry\b|try again|resume live view|continue live view|live.?video.*fortsetzen|neu laden|\breconnecter\b|r[ée]essayer|volver a conectar|\breintentar\b|\briconnetti\b|\briprova\b|opnieuw verbinden|opnieuw proberen/i;
  const negative = /live.?video beenden|live.?videos? starten|end live view|stop live view|start live views?|terminer.*vid[ée]o|d[ée]marrer.*vid[ée]o|finalizar.*v[ií]deo|iniciar.*v[ií]deo|termina.*video|avvia.*video|livebeeld be[ëe]indigen|livebeeld starten|abbrechen|\bcancel\b|schließen|\bclose\b|sirene|\bsiren\b|einstellungen|\bsettings\b/i;

  function getShadow(el) {
    try { return el.shadowRoot || chrome.dom?.openOrClosedShadowRoot?.(el) || null; } catch (_) { return null; }
  }

  function visible(el) {
    try {
      if (!el || !el.isConnected) return false;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
    } catch (_) {
      return false;
    }
  }

  function disabled(el) {
    try { return !el || el.disabled === true || el.getAttribute?.('aria-disabled') === 'true' || el.hasAttribute?.('disabled'); } catch (_) { return false; }
  }

  function excluded(el) {
    try {
      const id = el.getAttribute?.('data-testid');
      if (id === 'device-preview-list__start-live-views-button' || id === 'camera-preview-tile__tile-action') return true;
      if (el.closest?.('[data-testid="camera-preview-tile"],[data-testid="device-preview-list"]')) return true;
      return false;
    } catch (_) {
      return false;
    }
  }

  function collectRoots(start = document) {
    const out = [];
    const seen = new Set();
    function visit(root) {
      if (!root || seen.has(root) || !root.querySelectorAll) return;
      seen.add(root);
      out.push(root);
      let all = [];
      try { all = root.querySelectorAll('*'); } catch (_) {}
      for (const el of all) {
        const shadow = getShadow(el);
        if (shadow) visit(shadow);
      }
    }
    visit(start);
    return out;
  }

  function queryDeep(rootEl, selector) {
    const subRoots = collectRoots(rootEl);
    const rs = getShadow(rootEl);
    if (rs) for (const s of collectRoots(rs)) if (!subRoots.includes(s)) subRoots.push(s);
    for (const r of subRoots) {
      try {
        const hit = r.querySelector(selector);
        if (hit) return hit;
      } catch (_) {}
    }
    return null;
  }

  function textOf(el) {
    if (!el) return '';
    const values = [el.innerText, el.textContent];
    for (const name of ['aria-label', 'title', 'name', 'value']) {
      try { values.push(el.getAttribute?.(name)); } catch (_) {}
    }
    try {
      const rootNode = el.getRootNode?.();
      if (rootNode && rootNode.host && rootNode.host !== el) {
        values.push(rootNode.host.innerText, rootNode.host.textContent);
      }
    } catch (_) {}
    return norm([...new Set(values.map(norm).filter(Boolean))].join(' '));
  }

  function resolveTarget(el) {
    if (!el) return null;
    if (el.tagName === 'BUTTON' || el.matches?.('input[type="button"],input[type="submit"],a')) return el;
    const shadow = getShadow(el);
    if (shadow) {
      const inner = queryDeep(shadow, 'button,[role="button"],input[type="button"],input[type="submit"],a');
      if (inner && visible(inner) && !disabled(inner)) return inner;
    }
    const nested = queryDeep(el, 'button,[role="button"],input[type="button"],input[type="submit"],a');
    if (nested && nested !== el && visible(nested) && !disabled(nested)) return nested;
    return el;
  }

  function activate(el, reason) {
    const target = resolveTarget(el);
    if (!target || !visible(target) || disabled(target) || excluded(target)) {
      return {clicked: false, reason: `${reason}-unclickable`};
    }
    try {
      if (document.documentElement) document.documentElement.dataset[STAMP_ATTR] = String(Date.now());
    } catch (_) {}
    try { target.scrollIntoView({block: 'center', inline: 'center'}); } catch (_) {}
    try { target.focus({preventScroll: true}); } catch (_) {}

    try {
      const rect = target.getBoundingClientRect();
      const x = rect.left + Math.max(1, rect.width / 2);
      const y = rect.top + Math.max(1, rect.height / 2);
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
      if (window.PointerEvent) target.dispatchEvent(new PointerEvent('pointerdown', {...common, pointerId: 1, pointerType: 'mouse', isPrimary: true}));
      target.dispatchEvent(new MouseEvent('mousedown', common));
      if (window.PointerEvent) target.dispatchEvent(new PointerEvent('pointerup', {...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true}));
      target.dispatchEvent(new MouseEvent('mouseup', {...common, buttons: 0}));
      target.dispatchEvent(new MouseEvent('click', {...common, buttons: 0}));
      return {clicked: true, reason};
    } catch (_) {
      return {clicked: false, reason: `${reason}-failed`};
    }
  }

  const allRoots = collectRoots();

  // 1. Authoritative global reconnect modal sits on top with backdrop.
  for (const root of allRoots) {
    let modal = null;
    try { modal = root.querySelector('[data-testid="live-view__global-reconnect-modal"]'); } catch (_) {}
    if (!modal || !visible(modal)) continue;
    const button = queryDeep(modal, '[data-testid="modal__accept-button"]');
    if (button && visible(button) && !disabled(button)) return activate(button, 'fallback-paused');
  }

  // 2. Authoritative Ring live-view error modals (live_view_has_ended, client_inactive, etc.).
  for (const root of allRoots) {
    let panel = null;
    try { panel = root.querySelector('[data-testid^="live-view__error-modal__"]'); } catch (_) {}
    if (!panel || !visible(panel)) continue;
    const button = queryDeep(panel, '[data-testid="video-error__button"]');
    if (button && visible(button) && !disabled(button)) return activate(button, 'fallback-error-panel');
    return {clicked: false, reason: 'fallback-error-not-ready'};
  }

  // 3. Do not touch generic buttons if a video is actively playing.
  for (const root of allRoots) {
    let vids = [];
    try { vids = root.querySelectorAll('video'); } catch (_) {}
    for (const v of vids) {
      try {
        if (visible(v) && (v.srcObject || v.currentSrc || v.src) && !v.paused && !v.ended && v.readyState >= 2) {
          return {clicked: false, reason: 'stream-running'};
        }
      } catch (_) {}
    }
  }

  // 4. Only run generic reconnect matching if Live View is actually open.
  const hasLiveViewParam = new URLSearchParams(window.location.search).has('lv_d');
  const hasLiveViewDom = allRoots.some(r => {
    try {
      const c = r.querySelector('[data-testid="lv-manager"],[data-testid="lv-cam__cam-container"],#mclv-fullscreem-container');
      return !!(c && visible(c));
    } catch (_) {
      return false;
    }
  });
  if (!hasLiveViewParam && !hasLiveViewDom) {
    return {clicked: false, reason: 'dashboard-idle'};
  }

  const selector = 'button,[role="button"],a,input[type="button"],input[type="submit"],[tabindex="0"],c2-button,[data-testid*="button" i]';
  const candidates = [];
  const seen = new Set();
  for (const root of allRoots) {
    let nodes = [];
    try { nodes = root.querySelectorAll(selector); } catch (_) {}
    for (const el of nodes) {
      if (seen.has(el) || !visible(el) || disabled(el) || excluded(el)) continue;
      seen.add(el);
      const text = textOf(el);
      if (!text || negative.test(text)) continue;
      if (!(exactReconnect.test(text) || reconnectish.test(text))) continue;
      let score = exactReconnect.test(text) ? 1200 : 400;
      if (el.tagName === 'BUTTON') score += 400;
      else if (el.tagName === 'C2-BUTTON') score += 220;
      candidates.push({el, score});
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  if (!candidates.length) return {clicked: false, reason: 'no-button'};
  return activate(candidates[0].el, 'fallback-generic');
}

async function scanSingleTab(tabId, reason = 'watchdog') {
  if (!Number.isInteger(tabId)) return;
  if (!(await isExtensionEnabled())) {
    await applyToolbarBadge();
    return;
  }

  let handledByContentScript = false;
  try {
    const response = await sendTabMessageSmart(
      tabId,
      {type: 'force-scan', reason},
      {accept: r => Boolean(r?.handled)}
    );
    if (response && response.handled === true) {
      handledByContentScript = true;
    }
  } catch (_) {
    handledByContentScript = false;
  }

  if (!handledByContentScript) {
    try {
      await chrome.scripting.executeScript({
        target: {tabId, allFrames: true},
        func: emergencyReconnectScan,
        world: 'MAIN'
      });
    } catch (_) {}
  }
}

async function scanRingTabs(reason = 'watchdog') {
  if (!(await isExtensionEnabled())) {
    await applyToolbarBadge();
    return;
  }
  const tabs = await ringTabs();
  if (!tabs.length) {
    tabBadges.clear();
    await applyToolbarBadge();
    return;
  }
  for (const tab of tabs) {
    if (!Number.isInteger(tab.id)) continue;
    await scanSingleTab(tab.id, reason);
  }
}

function newRequestId() {
  try { return crypto.randomUUID(); }
  catch (_) { return `${Date.now()}-${Math.random().toString(36).slice(2)}`; }
}

function extractCameraIdFromUrl(url) {
  try {
    return String(new URL(url).searchParams.get('lv_d') || '').trim();
  } catch (_) {
    return '';
  }
}

function mergeCameras(existing, incoming) {
  const byId = new Map();
  for (const cam of existing || []) {
    if (cam && cam.id) byId.set(String(cam.id), {...cam});
  }
  for (const cam of incoming || []) {
    if (!cam || !cam.id || !isRingUrl(cam.url)) continue;
    const id = String(cam.id);
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, {
        id,
        name: String(cam.name || `Camera ${id}`).slice(0, 80),
        locationId: String(cam.locationId || ''),
        url: cam.url,
        isOpen: Boolean(cam.isOpen),
        isLive: Boolean(cam.isLive)
      });
    } else {
      const incomingGeneric = /^Camera\s+\d+$/i.test(String(cam.name || ''));
      const prevGeneric = /^Camera\s+\d+$/i.test(String(prev.name || ''));
      if (cam.name && (!prev.name || (prevGeneric && !incomingGeneric))) {
        prev.name = String(cam.name).slice(0, 80);
      }
      if (!prev.locationId && cam.locationId) prev.locationId = String(cam.locationId);
      if (cam.url && !prev.url) prev.url = cam.url;
      prev.isOpen = prev.isOpen || Boolean(cam.isOpen);
      prev.isLive = prev.isLive || Boolean(cam.isLive);
    }
  }

  return [...byId.values()].sort((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    if (a.isOpen !== b.isOpen) return a.isOpen ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

async function findTargetRingTab(cameraId = '') {
  const tabs = await ringTabs();
  if (!tabs.length) return null;
  const cleanId = String(cameraId || '').trim();
  if (cleanId) {
    const exact = tabs.find(t => Number.isInteger(t.id) && extractCameraIdFromUrl(t.url || '') === cleanId);
    if (exact) return exact;
  }
  const live = tabs.find(t => Number.isInteger(t.id) && tabBadges.get(t.id) === 'live');
  return live || tabs.find(t => Number.isInteger(t.id)) || null;
}

// ---------------------------------------------------------------------------
// Audio & microphone policy enforcement
// ---------------------------------------------------------------------------

/**
 * Synchronizes Chrome tab mute state and Ring's on-page Sound/Mic controls.
 * Safety guarantees:
 *  - Microphone is always turned OFF when the popup closes.
 *  - Sound stays ON while the microphone is active.
 */
async function applyAudioPolicy(isPopupOpen) {
  const settings = await getStoredSettings();
  const tabs = await ringTabs();
  if (!isPopupOpen) {
    activeMicTabIds.clear();
  }
  if (!tabs.length) return;

  // Persist user's exact Sound ON / Muted button state from the mini-cam viewer.
  const baseShouldHear = settings.enabled && settings.soundEnabled;

  for (const tab of tabs) {
    if (!Number.isInteger(tab.id)) continue;
    const micActiveHere = isPopupOpen && activeMicTabIds.has(tab.id);
    const shouldHear = baseShouldHear || micActiveHere;
    try {
      await chrome.tabs.update(tab.id, {muted: !shouldHear});
    } catch (_) {}

    const payload = {type: 'set-media-controls', sound: shouldHear};
    // Hard safety rule: microphone is ALWAYS turned off whenever the popup closes.
    if (!isPopupOpen) {
      payload.mic = false;
    }
    try {
      await sendTabMessageSmart(tab.id, payload, {
        accept: res => Boolean(res?.media?.soundAvailable || res?.media?.micAvailable)
      });
    } catch (_) {}
  }
}

async function toggleSoundForCamera({cameraId, enabled}) {
  const desired = Boolean(enabled);
  const tab = await findTargetRingTab(cameraId);

  // Hard rule: Sound CANNOT be muted while the microphone is ON.
  if (!desired && tab && Number.isInteger(tab.id) && activeMicTabIds.has(tab.id)) {
    try { await chrome.tabs.update(tab.id, {muted: false}); } catch (_) {}
    return {ok: false, soundOn: true, micLocked: true};
  }

  lastManualMediaActionAt = Date.now();
  await saveStoredSoundEnabled(desired);

  if (!tab || !Number.isInteger(tab.id)) {
    return {ok: true, soundOn: desired};
  }
  try {
    await chrome.tabs.update(tab.id, {muted: !desired});
  } catch (_) {}
  try {
    const res = await sendTabMessageSmart(
      tab.id,
      {type: 'set-media-controls', sound: desired},
      {accept: r => Boolean(r?.media?.soundAvailable || r?.media?.micAvailable)}
    );
    return {ok: true, soundOn: desired, media: res?.media || null};
  } catch (_) {
    return {ok: true, soundOn: desired};
  }
}

async function toggleMicForCamera({cameraId, enabled}) {
  // Hard safety rule: microphone can ONLY be enabled while the popup is open.
  const desired = Boolean(enabled) && activePopupPorts.size > 0;
  const tab = await findTargetRingTab(cameraId);
  if (!tab || !Number.isInteger(tab.id)) {
    return {ok: false, micOn: false};
  }

  lastManualMediaActionAt = Date.now();

  if (desired) {
    // Hard rule: turning Mic ON automatically turns Sound ON and keeps it ON while Mic is active.
    activeMicTabIds.add(tab.id);
    await saveStoredSoundEnabled(true);
    try { await chrome.tabs.update(tab.id, {muted: false}); } catch (_) {}
    try {
      const res = await sendTabMessageSmart(
        tab.id,
        {type: 'set-media-controls', sound: true, mic: true},
        {accept: r => Boolean(r?.media?.micAvailable || r?.media?.soundAvailable)}
      );
      if (!res) {
        activeMicTabIds.delete(tab.id);
        return {ok: false, micOn: false};
      }
      return {ok: true, micOn: true, soundOn: true, media: res?.media || null};
    } catch (_) {
      activeMicTabIds.delete(tab.id);
      return {ok: false, micOn: false};
    }
  }

  activeMicTabIds.delete(tab.id);
  try {
    const res = await sendTabMessageSmart(
      tab.id,
      {type: 'set-media-controls', mic: false},
      {accept: r => Boolean(r?.media?.micAvailable || r?.media?.soundAvailable)}
    );
    return {ok: true, micOn: false, media: res?.media || null};
  } catch (_) {
    return {ok: false, micOn: false};
  }
}

// ---------------------------------------------------------------------------
// Inline mini-player preview capture & background tab camera preparation
// ---------------------------------------------------------------------------

/** Polls Ring tabs in priority order and returns the freshest safe raster preview frame. */
async function captureBestPreview(targetCameraId = '', {allowFallback = false} = {}) {
  const tabs = await ringTabs();
  if (!tabs.length) {
    lastPreviewCache = null;
    return null;
  }

  const settings = await getStoredSettings();
  const cleanTargetId = String(targetCameraId || '').trim();
  const ordered = [...tabs].sort((a, b) => {
    if (cleanTargetId) {
      const aMatch = extractCameraIdFromUrl(a.url || '') === cleanTargetId ? 1 : 0;
      const bMatch = extractCameraIdFromUrl(b.url || '') === cleanTargetId ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
    }
    const aLive = tabBadges.get(a.id) === 'live' ? 1 : 0;
    const bLive = tabBadges.get(b.id) === 'live' ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    return (b.active ? 1 : 0) - (a.active ? 1 : 0);
  });

  let authRequiredTabId = null;
  const now = Date.now();

  for (const tab of ordered) {
    if (!Number.isInteger(tab.id)) continue;
    if (isRingAuthUrl(tab.url)) {
      clearPendingLaunch(tab.id);
      if (authRequiredTabId === null) authRequiredTabId = tab.id;
      continue;
    }
    const pending = pendingCameraLaunches.get(tab.id);
    if (pending && !pending.timerId && tab.status === 'complete') {
      tryCompletePendingLaunch(tab.id);
    }
    try {
      const preview = await sendTabMessageSmart(
        tab.id,
        {
          type: 'capture-preview',
          cameraId: cleanTargetId,
          allowAnyCamera: Boolean(allowFallback)
        },
        {accept: r => Boolean(r?.authRequired || isSafePreviewDataUrl(r?.dataUrl))}
      );
      if (preview?.authRequired) {
        clearPendingLaunch(tab.id);
        if (authRequiredTabId === null) authRequiredTabId = tab.id;
        continue;
      }
      if (preview && isSafePreviewDataUrl(preview.dataUrl)) {
        clearPendingLaunch(tab.id);
        let effectiveTabMuted = Boolean(tab.mutedInfo?.muted);
        const media = preview.media || {soundAvailable: false, soundOn: false, micAvailable: false, micOn: false};
        if (media.micOn) activeMicTabIds.add(tab.id);
        else activeMicTabIds.delete(tab.id);

        const shouldHear = settings.enabled && (settings.soundEnabled || Boolean(media.micOn));
        const canAutoSync =
          now - lastManualMediaActionAt > 2500 &&
          now - (lastAutoAudioSyncAt.get(tab.id) || 0) > 2500;

        if (shouldHear && effectiveTabMuted) {
          try {
            await chrome.tabs.update(tab.id, {muted: false});
            effectiveTabMuted = false;
          } catch (_) {}
        } else if (!shouldHear && !effectiveTabMuted) {
          try {
            await chrome.tabs.update(tab.id, {muted: true});
            effectiveTabMuted = true;
          } catch (_) {}
        }

        if (canAutoSync && media.soundAvailable && Boolean(media.soundOn) !== shouldHear) {
          lastAutoAudioSyncAt.set(tab.id, now);
          sendTabMessageSmart(
            tab.id,
            {type: 'set-media-controls', sound: shouldHear},
            {accept: r => Boolean(r?.media?.soundAvailable)}
          ).catch(() => {});
        }

        const result = {
          ...preview,
          media: {
            ...media,
            soundOn: shouldHear && (Boolean(media.soundOn) || Boolean(media.micOn)) && !effectiveTabMuted
          }
        };
        lastPreviewCache = {
          preview: result,
          cameraId: result.cameraId || cleanTargetId || '',
          capturedAt: Date.now()
        };
        return result;
      }
    } catch (_) {}
  }
  if (authRequiredTabId !== null) {
    lastPreviewCache = null;
    return {authRequired: true, tabId: authRequiredTabId};
  }
  return null;
}

async function tryCompletePendingLaunch(tabId) {
  const pending = pendingCameraLaunches.get(tabId);
  if (!pending) return;
  if (pending.timerId) {
    clearTimeout(pending.timerId);
    pending.timerId = null;
  }
  if (Date.now() - pending.createdAt > PENDING_LAUNCH_TTL_MS) {
    clearPendingLaunch(tabId);
    return;
  }

  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_) {
    clearPendingLaunch(tabId);
    return;
  }

  if (!tab || !isRingUrl(tab.url)) {
    clearPendingLaunch(tabId);
    return;
  }

  if (isRingAuthUrl(tab.url)) {
    clearPendingLaunch(tabId);
    return;
  }

  if (extractCameraIdFromUrl(tab.url || '') === pending.cameraId) {
    clearPendingLaunch(tabId);
    return;
  }

  pending.attempts += 1;

  try {
    const res = await sendTabMessageSmart(
      tabId,
      {
        type: 'open-camera-tile',
        cameraId: pending.cameraId,
        cameraName: pending.cameraName
      },
      {topFrameOnly: true}
    );

    if (res?.authRequired) {
      clearPendingLaunch(tabId);
      return;
    }
    if (res?.opened) {
      clearPendingLaunch(tabId);
      return;
    }
  } catch (_) {}

  if (pending.attempts >= PENDING_LAUNCH_MAX_ATTEMPTS) {
    // Fallback only AFTER the Ring Dashboard tab has loaded & hydrated its session:
    // navigate same-origin from inside the tab (keeps Ring Referer + session tokens).
    const fallbackUrl = pending.cameraUrl;
    clearPendingLaunch(tabId);
    try {
      const navRes = await sendTabMessageSmart(
        tabId,
        {
          type: 'navigate-camera-url',
          url: fallbackUrl
        },
        {topFrameOnly: true}
      );
      if (!navRes?.navigated) {
        await chrome.tabs.update(tabId, {url: fallbackUrl});
      }
    } catch (_) {
      try { await chrome.tabs.update(tabId, {url: fallbackUrl}); } catch (_) {}
    }
    return;
  }

  pending.timerId = setTimeout(() => {
    tryCompletePendingLaunch(tabId);
  }, PENDING_LAUNCH_RETRY_MS);
}

// Prepares or switches a Ring camera in a background tab WITHOUT stealing focus or opening any new popup window,
// so the user stays inside this LiveKeep popup and views the live stream directly inline.
// On cold start (no Ring tab open yet), opens the regular Ring Dashboard FIRST (without ?lv_d=) and clicks
// the camera tile directly on the loaded dashboard — avoiding Ring's direct deep-link password challenge.
async function prepareCameraInBackground({cameraId, cameraName, url}) {
  if (!isRingUrl(url)) {
    return {prepared: false, reason: 'invalid-url'};
  }

  const settings = await getStoredSettings();
  const shouldMuteOnOpen = !settings.soundEnabled;
  const targetId = String(cameraId || extractCameraIdFromUrl(url)).trim();
  let cleanName = String(cameraName || '').trim();
  if (!cleanName && targetId) {
    const cached = await getCachedCameras();
    cleanName = cached.find(c => c.id === targetId)?.name || '';
  }

  const tabs = await ringTabs();
  const matchingTab = targetId
    ? tabs.find(tab => Number.isInteger(tab.id) && extractCameraIdFromUrl(tab.url || '') === targetId)
    : null;

  if (matchingTab) {
    clearPendingLaunch(matchingTab.id);
    try { await chrome.tabs.update(matchingTab.id, {muted: shouldMuteOnOpen}); } catch (_) {}
    scanSingleTab(matchingTab.id, 'popup-view');
    return {prepared: true, reused: true, tabId: matchingTab.id};
  }

  const idleRingTab = tabs.find(tab => Number.isInteger(tab.id) && !extractCameraIdFromUrl(tab.url || ''));
  if (idleRingTab) {
    if (isRingAuthUrl(idleRingTab.url)) {
      return {prepared: false, authRequired: true, tabId: idleRingTab.id};
    }
    try { await chrome.tabs.update(idleRingTab.id, {muted: shouldMuteOnOpen}); } catch (_) {}
    clearPendingLaunch(idleRingTab.id);
    try {
      const tileRes = await sendTabMessageSmart(
        idleRingTab.id,
        {
          type: 'open-camera-tile',
          cameraId: targetId,
          cameraName: cleanName
        },
        {topFrameOnly: true}
      );
      if (tileRes?.authRequired) {
        return {prepared: false, authRequired: true, tabId: idleRingTab.id};
      }
      if (tileRes?.opened) {
        return {prepared: true, reused: true, tabId: idleRingTab.id, mode: 'dashboard-tile'};
      }
    } catch (_) {}

    pendingCameraLaunches.set(idleRingTab.id, {
      cameraId: targetId,
      cameraName: cleanName,
      cameraUrl: url,
      createdAt: Date.now(),
      attempts: 0,
      timerId: null
    });
    tryCompletePendingLaunch(idleRingTab.id);
    return {prepared: true, reused: true, tabId: idleRingTab.id, mode: 'dashboard-tile'};
  }

  const reusableTab = tabs.find(tab => Number.isInteger(tab.id));
  if (reusableTab) {
    if (isRingAuthUrl(reusableTab.url)) {
      return {prepared: false, authRequired: true, tabId: reusableTab.id};
    }
    clearPendingLaunch(reusableTab.id);
    try { await chrome.tabs.update(reusableTab.id, {muted: shouldMuteOnOpen}); } catch (_) {}
    try {
      const navRes = await sendTabMessageSmart(
        reusableTab.id,
        {
          type: 'navigate-camera-url',
          url
        },
        {topFrameOnly: true}
      );
      if (navRes?.navigated) {
        return {prepared: true, reused: true, tabId: reusableTab.id, mode: 'same-origin-nav'};
      }
    } catch (_) {}
    await chrome.tabs.update(reusableTab.id, {url, muted: shouldMuteOnOpen});
    return {prepared: true, reused: true, tabId: reusableTab.id};
  }

  // Cold start (no Ring tab open yet): open the normal Ring Dashboard first WITHOUT ?lv_d=
  // so Ring initializes the regular dashboard session instead of triggering its deep-link password gate.
  const dashboardUrl = buildDashboardUrl(url);
  const created = await chrome.tabs.create({url: dashboardUrl, active: false});
  if (Number.isInteger(created?.id)) {
    try { await chrome.tabs.update(created.id, {muted: shouldMuteOnOpen}); } catch (_) {}
    pendingCameraLaunches.set(created.id, {
      cameraId: targetId,
      cameraName: cleanName,
      cameraUrl: url,
      createdAt: Date.now(),
      attempts: 0,
      timerId: null
    });
  }
  return {prepared: true, reused: false, tabId: created?.id ?? null, mode: 'dashboard-first', dashboardUrl};
}

async function focusRingTab({cameraId, url}) {
  if (!isRingUrl(url)) {
    return {focused: false, reason: 'invalid-url'};
  }

  const targetId = String(cameraId || extractCameraIdFromUrl(url)).trim();
  const tabs = await ringTabs();

  // If a Ring tab is currently showing a sign-in / identity prompt, bring that tab forward intact.
  const authTab = tabs.find(tab => Number.isInteger(tab.id) && isRingAuthUrl(tab.url));
  if (authTab) {
    if (Number.isInteger(authTab.windowId)) {
      try { await chrome.windows.update(authTab.windowId, {focused: true}); } catch (_) {}
    }
    await chrome.tabs.update(authTab.id, {active: true});
    return {focused: true, authTab: true};
  }

  const matchingTab = targetId
    ? tabs.find(tab => Number.isInteger(tab.id) && extractCameraIdFromUrl(tab.url || '') === targetId)
    : null;

  if (matchingTab) {
    if (Number.isInteger(matchingTab.windowId)) {
      try { await chrome.windows.update(matchingTab.windowId, {focused: true}); } catch (_) {}
    }
    await chrome.tabs.update(matchingTab.id, {active: true});
    return {focused: true};
  }

  const anyRingTab = tabs.find(tab => Number.isInteger(tab.id));
  if (anyRingTab) {
    if (Number.isInteger(anyRingTab.windowId)) {
      try { await chrome.windows.update(anyRingTab.windowId, {focused: true}); } catch (_) {}
    }
    // Never overwrite an existing Ring tab URL when focusing (preserves sign-in forms & dashboard state).
    await chrome.tabs.update(anyRingTab.id, {active: true});
    return {focused: true};
  }

  await chrome.tabs.create({url: buildDashboardUrl(url), active: true});
  return {focused: true};
}

// ---------------------------------------------------------------------------
// Live status aggregation & Chrome runtime/tab event listeners
// ---------------------------------------------------------------------------

/** Queries all open Ring tabs and merges their status, cameras, and diagnostic logs. */
async function collectLiveStatus() {
  const cachedCameras = await getCachedCameras();
  const tabs = await ringTabs();
  if (!tabs.length) {
    tabBadges.clear();
    activeMicTabIds.clear();
    lastPreviewCache = null;
    await applyToolbarBadge();
    const emptyStatus = {
      ringTabs: 0,
      cameraOpen: false,
      streamRunning: false,
      reconnectVisible: false,
      endedState: false,
      authRequired: false,
      lastClickAt: 0,
      cameras: cachedCameras,
      logs: []
    };
    lastStatusCache = {status: emptyStatus, capturedAt: Date.now()};
    return emptyStatus;
  }

  const requestId = newRequestId();
  let resolveWait = null;
  let settleTimer = null;
  let maxTimer = null;
  const expectedTabIds = new Set();
  const reportedTabIds = new Set();

  const aggregate = {
    ringTabs: tabs.length,
    cameraOpen: false,
    streamRunning: false,
    reconnectVisible: false,
    endedState: false,
    authRequired: tabs.some(tab => isRingAuthUrl(tab.url)),
    lastClickAt: 0,
    cameras: cachedCameras,
    liveCameras: [],
    camerasAuthoritative: false,
    logs: [],
    onTabReported(tabId) {
      if (Number.isInteger(tabId)) reportedTabIds.add(tabId);
      if (expectedTabIds.size > 0 && reportedTabIds.size >= expectedTabIds.size && !settleTimer) {
        settleTimer = setTimeout(() => {
          if (resolveWait) resolveWait();
        }, STATUS_EARLY_SETTLE_MS);
      }
    }
  };
  pendingStatusRequests.set(requestId, aggregate);

  await Promise.all(
    tabs.map(async tab => {
      if (!Number.isInteger(tab.id)) return;
      try {
        await chrome.tabs.sendMessage(tab.id, {type: 'status-request', requestId});
        expectedTabIds.add(tab.id);
      } catch (_) {}
    })
  );

  if (expectedTabIds.size > 0) {
    await new Promise(resolve => {
      resolveWait = () => {
        if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
        if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
        resolve();
      };
      if (reportedTabIds.size >= expectedTabIds.size) {
        settleTimer = setTimeout(resolveWait, STATUS_EARLY_SETTLE_MS);
      }
      maxTimer = setTimeout(resolveWait, STATUS_WINDOW_MS);
    });
  }

  pendingStatusRequests.delete(requestId);

  if (aggregate.camerasAuthoritative) {
    aggregate.cameras = aggregate.liveCameras;
    saveCachedCameras(aggregate.liveCameras, true);
  } else if (aggregate.liveCameras.length) {
    aggregate.cameras = mergeCameras(cachedCameras, aggregate.liveCameras);
    saveCachedCameras(aggregate.cameras, false);
  }

  const result = {
    ringTabs: aggregate.ringTabs,
    cameraOpen: aggregate.cameraOpen,
    streamRunning: aggregate.streamRunning,
    reconnectVisible: aggregate.reconnectVisible,
    endedState: aggregate.endedState,
    authRequired: !aggregate.streamRunning && aggregate.authRequired,
    lastClickAt: aggregate.lastClickAt,
    cameras: aggregate.cameras,
    logs: aggregate.logs
  };
  lastStatusCache = {status: result, capturedAt: Date.now()};
  return result;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) return;

  if (message?.type === 'badge-update' && typeof message.state === 'string') {
    if (!isRingTabSender(sender)) return;
    const tabId = sender.tab.id;
    if (message.state === 'idle') tabBadges.delete(tabId);
    else if (message.state === 'live' || message.state === 'recovering' || message.state === 'paused') {
      tabBadges.set(tabId, message.state);
    }
    applyToolbarBadge();
    return;
  }

  if (message?.type === 'main-world-click' && typeof message.token === 'string') {
    if (!isRingTabSender(sender)) {
      sendResponse({clicked: false, reason: 'unauthorized-sender'});
      return true;
    }
    if (!CLICK_TOKEN_REGEX.test(message.token)) {
      sendResponse({clicked: false, reason: 'invalid-token'});
      return true;
    }
    const tabId = sender.tab.id;
    const frameId = Number.isInteger(sender.frameId) ? sender.frameId : 0;
    const strategy = message.strategy === 'dom-only' ? 'dom-only' : 'react-first';

    chrome.scripting.executeScript({
      target: {tabId, frameIds: [frameId]},
      world: 'MAIN',
      func: mainWorldClickByToken,
      args: [message.token, strategy]
    })
      .then(results => {
        const result = results?.[0]?.result;
        sendResponse(result || {clicked: false, reason: 'no-result'});
      })
      .catch(() => sendResponse({clicked: false, reason: 'execute-failed'}));
    return true;
  }

  if (message?.type === 'status-report' && typeof message.requestId === 'string') {
    if (!isRingTabSender(sender)) return;
    const aggregate = pendingStatusRequests.get(message.requestId);
    if (!aggregate) return;
    const status = message.status || {};
    aggregate.cameraOpen ||= status.cameraOpen === true;
    aggregate.streamRunning ||= status.streamRunning === true;
    aggregate.reconnectVisible ||= status.reconnectVisible === true;
    aggregate.endedState ||= status.endedState === true;
    aggregate.authRequired ||= status.authRequired === true;
    if (Number(status.lastClickAt) > aggregate.lastClickAt) {
      aggregate.lastClickAt = Number(status.lastClickAt);
    }
    if (status.camerasAuthoritative === true) {
      aggregate.camerasAuthoritative = true;
    }
    if (Array.isArray(status.cameras) && status.cameras.length) {
      aggregate.liveCameras = mergeCameras(aggregate.liveCameras, status.cameras);
    }
    if (Array.isArray(status.logs) && status.logs.length) {
      aggregate.logs = [...status.logs, ...aggregate.logs].slice(0, 10);
    }
    if (typeof aggregate.onTabReported === 'function' && (status.isTopFrame !== false || status.streamRunning === true)) {
      aggregate.onTabReported(sender.tab?.id);
    }
    return;
  }

  // All privileged popup-* controls are strictly restricted to the extension's own popup page.
  if (typeof message?.type === 'string' && message.type.startsWith('popup-') && !isPopupSender(sender)) {
    sendResponse({ok: false, reason: 'unauthorized-sender'});
    return true;
  }

  if (message?.type === 'popup-fast-snapshot') {
    const now = Date.now();
    const freshPreview =
      lastPreviewCache &&
      now - lastPreviewCache.capturedAt <= PREVIEW_CACHE_TTL_MS &&
      isSafePreviewDataUrl(lastPreviewCache.preview?.dataUrl)
        ? lastPreviewCache.preview
        : null;
    const freshStatus =
      lastStatusCache && now - lastStatusCache.capturedAt <= STATUS_CACHE_TTL_MS
        ? lastStatusCache.status
        : null;
    sendResponse({preview: freshPreview, status: freshStatus});
    return true;
  }

  if (message?.type === 'popup-get-status') {
    collectLiveStatus()
      .then(sendResponse)
      .catch(() => sendResponse({
        ringTabs: 0,
        cameraOpen: false,
        streamRunning: false,
        reconnectVisible: false,
        endedState: false,
        authRequired: false,
        lastClickAt: 0,
        cameras: [],
        logs: []
      }));
    return true;
  }

  if (message?.type === 'popup-force-scan') {
    scanRingTabs('popup-manual')
      .then(() => collectLiveStatus())
      .then(sendResponse)
      .catch(() => sendResponse({
        ringTabs: 0,
        cameraOpen: false,
        streamRunning: false,
        reconnectVisible: false,
        endedState: false,
        authRequired: false,
        lastClickAt: 0,
        cameras: [],
        logs: []
      }));
    return true;
  }

  if (message?.type === 'popup-get-preview') {
    captureBestPreview(message.cameraId || '', {allowFallback: Boolean(message.allowFallback)})
      .then(sendResponse)
      .catch(() => sendResponse(null));
    return true;
  }

  if (message?.type === 'popup-view-camera') {
    prepareCameraInBackground({
      cameraId: message.cameraId,
      cameraName: message.cameraName,
      url: message.url
    })
      .then(sendResponse)
      .catch(() => sendResponse({prepared: false, reason: 'prepare-failed'}));
    return true;
  }

  if (message?.type === 'popup-focus-tab') {
    focusRingTab({
      cameraId: message.cameraId,
      url: message.url
    })
      .then(sendResponse)
      .catch(() => sendResponse({focused: false, reason: 'focus-failed'}));
    return true;
  }

  if (message?.type === 'popup-toggle-sound') {
    toggleSoundForCamera({
      cameraId: message.cameraId,
      enabled: message.enabled
    })
      .then(sendResponse)
      .catch(() => sendResponse({ok: false, soundOn: false}));
    return true;
  }

  if (message?.type === 'popup-toggle-mic') {
    toggleMicForCamera({
      cameraId: message.cameraId,
      enabled: message.enabled
    })
      .then(sendResponse)
      .catch(() => sendResponse({ok: false, micOn: false}));
    return true;
  }

  if (message?.type === 'popup-close-viewer') {
    lastPreviewCache = null;
    toggleMicForCamera({cameraId: message.cameraId, enabled: false})
      .then(() => applyAudioPolicy(false))
      .then(() => sendResponse({ok: true}))
      .catch(() => sendResponse({ok: false}));
    return true;
  }
});

// Tracks popup open/close lifecycle reliably: closing the popup ALWAYS forces the microphone off
// while keeping the user's saved Sound ON / Muted state intact.
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'livekeep-popup' || !isPopupSender(port.sender)) return;
  activePopupPorts.add(port);
  applyAudioPolicy(true);

  port.onDisconnect.addListener(() => {
    activePopupPorts.delete(port);
    if (activePopupPorts.size === 0) {
      applyAudioPolicy(false);
    }
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[SETTINGS_KEY]) return;
  const next = changes[SETTINGS_KEY].newValue;
  if (next?.enabled === false) {
    applyToolbarBadge();
    applyAudioPolicy(false);
  } else {
    applyToolbarBadge();
    applyAudioPolicy(activePopupPorts.size > 0);
    scanRingTabs('resumed');
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  clearPendingLaunch(tabId);
  activeMicTabIds.delete(tabId);
  lastAutoAudioSyncAt.delete(tabId);
  if (tabBadges.delete(tabId)) {
    applyToolbarBadge();
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  for (const name of LEGACY_ALARMS) {
    try { await chrome.alarms.clear(name); } catch (_) {}
  }
  await ensureAlarm();
  await applyToolbarBadge();
  scanRingTabs('installed');
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  applyToolbarBadge();
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM) scanRingTabs('alarm');
});

chrome.tabs.onActivated.addListener(async activeInfo => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    if (isRingUrl(tab?.url)) {
      scanSingleTab(tab.id, 'tab-activated');
    }
  } catch (_) {}
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && isRingUrl(tab?.url)) {
    if (pendingCameraLaunches.has(tabId)) {
      tryCompletePendingLaunch(tabId);
    }
    scanSingleTab(tabId, 'tab-updated');
    applyAudioPolicy(activePopupPorts.size > 0);
  }
});

ensureAlarm();
applyToolbarBadge();
