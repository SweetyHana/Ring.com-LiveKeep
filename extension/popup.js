/**
 * LiveKeep for Ring.com — Extension Popup Controller
 *
 * Manages the popup UI: instant cached snapshot hydration on reopen, inline
 * 16:9 camera preview polling, persistent Sound ON / Muted and Microphone
 * talkback controls, settings switches, and diagnostic log display.
 */
'use strict';

const SETTINGS_KEY = 'livekeepSettings';
const PREVIEW_LIVE_MS = 250;
const PREVIEW_CONNECTING_MS = 700;
const SAFE_PREVIEW_DATA_URL_REGEX = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_PREVIEW_DATA_URL_LEN = 512000;

// Cached DOM element references for the popup controls and inline viewer.
const card = document.querySelector('.status');
const title = document.getElementById('status-title');
const text = document.getElementById('status-text');
const scanBtn = document.getElementById('scan-btn');
const enabledToggle = document.getElementById('enabled-toggle');
const powerLabel = document.getElementById('power-label');
const keepAwakeToggle = document.getElementById('keep-awake-toggle');
const reloadToggle = document.getElementById('reload-toggle');
const logList = document.getElementById('log-list');
const cameraSection = document.getElementById('camera-section');
const cameraCount = document.getElementById('camera-count');
const cameraList = document.getElementById('camera-list');
const cameraEmptyHint = document.getElementById('camera-empty-hint');
const previewBox = document.getElementById('preview-box');
const previewImg = document.getElementById('preview-img');
const previewPlaceholder = document.getElementById('preview-placeholder');
const previewSpinner = document.getElementById('preview-spinner');
const previewPlaceholderText = document.getElementById('preview-placeholder-text');
const previewLoginBtn = document.getElementById('preview-login-btn');
const previewDot = document.getElementById('preview-dot');
const previewName = document.getElementById('preview-name');
const previewSoundBtn = document.getElementById('preview-sound-btn');
const previewMicBtn = document.getElementById('preview-mic-btn');
const previewMicHint = document.getElementById('preview-mic-hint');
const previewTabBtn = document.getElementById('preview-tab-btn');
const previewCloseBtn = document.getElementById('preview-close-btn');
const feedbackBtn = document.getElementById('feedback-btn');
const feedbackPanel = document.getElementById('feedback-panel');
const copyEmailBtn = document.getElementById('copy-email-btn');
const SUPPORT_EMAIL = 'hanagoetze@gmail.com';

// Persistent port notifies service-worker the exact moment this popup opens or closes,
// guaranteeing the microphone always turns off on close while keeping saved Sound state.
let popupPort = null;
try {
  popupPort = chrome.runtime.connect({name: 'livekeep-popup'});
} catch (_) {}

let isEnabled = true;
let lastViewedCameraId = '';
let savedSoundEnabled = false;
let latestCameras = [];
let selectedCamera = null;
let userClosedPreview = false;
let hasLiveFramePainted = false;
let viewActionSeq = 0;
let consecutivePreviewMisses = 0;
let switchingCameraUntil = 0;
let previewTimer = null;
let previewLoopRunning = false;
let micVerifyTimer = null;
let soundPendingUntil = 0;
let mediaState = {
  soundAvailable: false,
  soundOn: false,
  micAvailable: false,
  micOn: false
};

function setState(kind, heading, detail) {
  card.dataset.state = kind;
  title.textContent = heading;
  text.textContent = detail;
}

function setMicHintVisible(visible) {
  if (previewMicHint) {
    previewMicHint.hidden = !visible;
  }
}

function clearMicVerifyTimer() {
  if (micVerifyTimer) {
    clearTimeout(micVerifyTimer);
    micVerifyTimer = null;
  }
}

function updatePowerUi() {
  if (powerLabel) powerLabel.textContent = isEnabled ? 'ON' : 'OFF';
  if (scanBtn) scanBtn.disabled = !isEnabled;
  if (keepAwakeToggle) keepAwakeToggle.disabled = !isEnabled;
  if (reloadToggle) reloadToggle.disabled = !isEnabled;
}

// ---------------------------------------------------------------------------
// UI state rendering & media control button synchronization
// ---------------------------------------------------------------------------

/** Syncs Sound and Mic dock buttons, locking Sound ON whenever Mic is active. */
function updateMediaButtons() {
  const soundLockedByMic = Boolean(mediaState.micOn);
  const effectiveSoundOn = soundLockedByMic || Boolean(mediaState.soundOn);

  if (previewSoundBtn) {
    previewSoundBtn.disabled = !selectedCamera || !mediaState.soundAvailable || soundLockedByMic;
    previewSoundBtn.dataset.locked = soundLockedByMic ? 'true' : 'false';
    previewSoundBtn.dataset.active = effectiveSoundOn ? 'true' : 'false';
    const soundLabel = previewSoundBtn.querySelector('.dock-label');
    if (soundLabel) soundLabel.textContent = effectiveSoundOn ? 'Sound ON' : 'Muted';
    previewSoundBtn.title = soundLockedByMic
      ? 'Sound stays ON while microphone is active — turn Mic off first to mute'
      : mediaState.soundAvailable
        ? (effectiveSoundOn ? 'Mute camera audio (saved)' : 'Enable camera audio (saved)')
        : 'Waiting for Ring audio stream';
  }

  if (previewMicBtn) {
    previewMicBtn.disabled = !selectedCamera || !mediaState.micAvailable;
    previewMicBtn.dataset.active = mediaState.micOn ? 'true' : 'false';
    const micLabel = previewMicBtn.querySelector('.dock-label');
    if (micLabel) micLabel.textContent = mediaState.micOn ? 'Mic ON' : 'Mic';
    previewMicBtn.title = mediaState.micAvailable
      ? (mediaState.micOn ? 'Turn microphone off' : 'Turn microphone on (also turns Sound ON; auto-mutes on close)')
      : 'Waiting for Ring microphone control';
  }
}

function renderLogs(logs) {
  logList.textContent = '';
  if (!Array.isArray(logs) || !logs.length) {
    const empty = document.createElement('li');
    empty.className = 'log-empty';
    empty.textContent = 'No events recorded in the current tab yet.';
    logList.appendChild(empty);
    return;
  }

  for (const entry of logs) {
    const li = document.createElement('li');
    li.className = 'log-item';

    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = entry.time || '--:--:--';

    const label = document.createElement('strong');
    label.textContent = entry.event || 'Info';

    const detail = document.createElement('span');
    detail.textContent = entry.detail ? ` — ${entry.detail}` : '';

    li.append(time, label, detail);
    logList.appendChild(li);
  }
}

function showInlinePlaceholder(cameraName, message, {authRequired = false} = {}) {
  if (!previewBox) return;
  previewBox.hidden = false;
  if (cameraSection) cameraSection.hidden = false;
  if (previewName) previewName.textContent = cameraName || 'Live View';
  if (previewDot) previewDot.dataset.state = 'connecting';
  if (previewImg) previewImg.hidden = true;
  if (previewPlaceholder) previewPlaceholder.hidden = false;
  if (previewSpinner) previewSpinner.hidden = Boolean(authRequired);
  if (previewLoginBtn) previewLoginBtn.hidden = !authRequired;
  if (previewPlaceholderText) {
    previewPlaceholderText.textContent = authRequired
      ? 'Ring is asking to confirm your identity.'
      : (message || 'Connecting to camera…');
  }
  if (previewTabBtn) previewTabBtn.hidden = !selectedCamera?.url;
  clearMicVerifyTimer();
  setMicHintVisible(false);
  mediaState = {soundAvailable: false, soundOn: savedSoundEnabled, micAvailable: false, micOn: false};
  updateMediaButtons();
}

function stopPreviewLoop() {
  previewLoopRunning = false;
  if (previewTimer) {
    clearTimeout(previewTimer);
    previewTimer = null;
  }
}

function schedulePreviewTick(delayMs) {
  if (!previewLoopRunning || !isEnabled || !selectedCamera) return;
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(pollPreviewFrame, delayMs);
}

// ---------------------------------------------------------------------------
// Inline mini-player frame rendering & background polling loop
// ---------------------------------------------------------------------------

/** Validates and paints a local raster preview frame into the popup 16:9 stage. */
function applyPreviewFrame(preview, fallbackName) {
  if (
    !preview ||
    typeof preview.dataUrl !== 'string' ||
    preview.dataUrl.length > MAX_PREVIEW_DATA_URL_LEN ||
    !SAFE_PREVIEW_DATA_URL_REGEX.test(preview.dataUrl)
  ) {
    return false;
  }

  hasLiveFramePainted = true;
  if (cameraSection) cameraSection.hidden = false;
  if (previewBox) previewBox.hidden = false;
  if (previewImg) {
    previewImg.src = preview.dataUrl;
    previewImg.hidden = false;
  }
  if (previewPlaceholder) previewPlaceholder.hidden = true;
  if (previewLoginBtn) previewLoginBtn.hidden = true;
  if (previewSpinner) previewSpinner.hidden = false;
  if (previewDot) previewDot.dataset.state = 'live';
  if (previewName) previewName.textContent = preview.cameraName || fallbackName || 'Live View';
  if (previewTabBtn) previewTabBtn.hidden = !selectedCamera?.url;

  if (preview.media) {
    const soundLocked = Date.now() < soundPendingUntil;
    const micActive = Boolean(preview.media.micOn);
    if (micActive && !savedSoundEnabled) {
      savedSoundEnabled = true;
    }
    mediaState = {
      soundAvailable: Boolean(preview.media.soundAvailable),
      soundOn: micActive
        ? true
        : soundLocked
          ? savedSoundEnabled
          : (savedSoundEnabled && Boolean(preview.media.soundOn)),
      micAvailable: Boolean(preview.media.micAvailable),
      micOn: micActive
    };
    if (mediaState.micOn) {
      clearMicVerifyTimer();
      setMicHintVisible(false);
    }
    updateMediaButtons();
  }

  if (card?.dataset?.state !== 'live') {
    setState('live', 'Live View is active', `Streaming ${preview.cameraName || fallbackName || 'Live View'} locally inside popup.`);
  }
  return true;
}

async function pollPreviewFrame() {
  if (!previewLoopRunning || !isEnabled || !selectedCamera) return;
  const mySeq = viewActionSeq;
  const requestedId = selectedCamera.id;
  const requestedName = selectedCamera.name || `Camera ${requestedId}`;
  const allowFallback = Date.now() >= switchingCameraUntil;

  try {
    const preview = await chrome.runtime.sendMessage({
      type: 'popup-get-preview',
      cameraId: requestedId,
      allowFallback
    });

    if (mySeq !== viewActionSeq || !previewLoopRunning || !selectedCamera || selectedCamera.id !== requestedId) return;

    if (preview?.authRequired) {
      consecutivePreviewMisses = 0;
      hasLiveFramePainted = false;
      showInlinePlaceholder(requestedName, '', {authRequired: true});
      setState('recovering', 'Ring sign-in required', 'Ring is asking to confirm your identity in the background tab.');
      schedulePreviewTick(1200);
      return;
    }

    if (applyPreviewFrame(preview, requestedName)) {
      consecutivePreviewMisses = 0;
      if (allowFallback && preview.cameraId && preview.cameraId !== selectedCamera.id) {
        const matched = latestCameras.find(c => c.id === preview.cameraId) || preview.camera;
        if (matched) {
          selectedCamera = matched;
          lastViewedCameraId = matched.id;
          renderCameras(latestCameras);
        }
      }
      schedulePreviewTick(PREVIEW_LIVE_MS);
      return;
    }
  } catch (_) {}

  if (mySeq !== viewActionSeq || !previewLoopRunning || !selectedCamera || selectedCamera.id !== requestedId) return;

  consecutivePreviewMisses += 1;

  if (previewImg && previewImg.hidden) {
    showInlinePlaceholder(requestedName, `Loading ${requestedName} in background…`);
  } else if (consecutivePreviewMisses >= 8) {
    hasLiveFramePainted = false;
    showInlinePlaceholder(requestedName, `Reconnecting to ${requestedName}…`);
  } else if (consecutivePreviewMisses >= 4 && previewDot) {
    previewDot.dataset.state = 'connecting';
  }
  schedulePreviewTick(PREVIEW_CONNECTING_MS);
}

function startPreviewLoop() {
  stopPreviewLoop();
  if (!isEnabled || !selectedCamera) return;
  previewLoopRunning = true;
  pollPreviewFrame();
}

async function viewCameraInline(camera) {
  if (!camera || !camera.url || !isEnabled) return;
  const mySeq = ++viewActionSeq;
  const switching = !selectedCamera || selectedCamera.id !== camera.id;
  selectedCamera = camera;
  lastViewedCameraId = camera.id;
  userClosedPreview = false;
  consecutivePreviewMisses = 0;
  switchingCameraUntil = Date.now() + 3000;
  if (switching) {
    hasLiveFramePainted = false;
  }
  saveSettings(false);

  if (switching || !previewImg || previewImg.hidden) {
    showInlinePlaceholder(camera.name, `Opening ${camera.name} in popup…`);
  }
  renderCameras(latestCameras);

  // Opens/switches the camera in a quiet background Ring tab (active: false) so THIS popup stays open.
  try {
    const prep = await chrome.runtime.sendMessage({
      type: 'popup-view-camera',
      cameraId: camera.id,
      cameraName: camera.name || '',
      url: camera.url
    });
    if (mySeq !== viewActionSeq) return;
    if (prep?.authRequired) {
      showInlinePlaceholder(camera.name, '', {authRequired: true});
      setState('recovering', 'Ring sign-in required', 'Ring is asking to confirm your identity in the background tab.');
    }
  } catch (_) {}

  if (mySeq !== viewActionSeq) return;
  startPreviewLoop();
}

async function closeInlineViewer() {
  viewActionSeq += 1;
  const prevId = selectedCamera?.id || '';
  userClosedPreview = true;
  hasLiveFramePainted = false;
  consecutivePreviewMisses = 0;
  selectedCamera = null;
  lastViewedCameraId = '';
  saveSettings(false);
  stopPreviewLoop();
  clearMicVerifyTimer();
  setMicHintVisible(false);
  if (previewBox) previewBox.hidden = true;
  if (previewImg) {
    previewImg.hidden = true;
    previewImg.removeAttribute('src');
  }
  mediaState = {soundAvailable: false, soundOn: savedSoundEnabled, micAvailable: false, micOn: false};
  updateMediaButtons();
  renderCameras(latestCameras);
  try {
    await chrome.runtime.sendMessage({type: 'popup-close-viewer', cameraId: prevId});
  } catch (_) {}
}

async function focusSelectedInTab() {
  if (!selectedCamera?.url) return;
  try {
    await chrome.runtime.sendMessage({
      type: 'popup-focus-tab',
      cameraId: selectedCamera.id,
      url: selectedCamera.url
    });
  } catch (_) {}
}

async function handleToggleSound() {
  // Hard rule: Sound cannot be muted while Mic is ON.
  if (!selectedCamera || !mediaState.soundAvailable || mediaState.micOn) return;
  const next = !mediaState.soundOn;
  soundPendingUntil = Date.now() + 900;
  savedSoundEnabled = next;
  mediaState.soundOn = next;
  updateMediaButtons();
  saveSettings(false);
  try {
    await chrome.runtime.sendMessage({
      type: 'popup-toggle-sound',
      cameraId: selectedCamera.id,
      enabled: next
    });
  } catch (_) {}
}

async function handleToggleMic() {
  if (!selectedCamera || !mediaState.micAvailable) return;
  const next = !mediaState.micOn;
  clearMicVerifyTimer();
  setMicHintVisible(false);
  mediaState.micOn = next;

  if (next) {
    // Hard rule: turning Mic ON automatically turns Sound ON and locks it ON until Mic is OFF again.
    soundPendingUntil = Date.now() + 900;
    savedSoundEnabled = true;
    mediaState.soundOn = true;
    saveSettings(false);
  }
  updateMediaButtons();

  if (next) {
    // If Chrome has not yet granted microphone permission on Ring.com, Ring's mic button
    // stays aria-pressed="false" in a background tab — show a clear one-line guidance hint.
    micVerifyTimer = setTimeout(() => {
      micVerifyTimer = null;
      if (selectedCamera && !mediaState.micOn) {
        setMicHintVisible(true);
      }
    }, 950);
  }

  try {
    await chrome.runtime.sendMessage({
      type: 'popup-toggle-mic',
      cameraId: selectedCamera.id,
      enabled: next
    });
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// Camera list rendering, status updates, and fast reopen hydration
// ---------------------------------------------------------------------------

/** Renders the local camera list and highlights the currently viewed camera. */
function renderCameras(cameras) {
  latestCameras = Array.isArray(cameras) ? cameras : [];
  if (!cameraSection || !cameraList) return;
  if (!isEnabled) {
    cameraSection.hidden = true;
    return;
  }

  cameraSection.hidden = false;
  if (cameraCount) {
    cameraCount.textContent = `${latestCameras.length} ${latestCameras.length === 1 ? 'camera' : 'cameras'}`;
  }

  cameraList.textContent = '';
  if (!latestCameras.length) {
    if (cameraEmptyHint) cameraEmptyHint.hidden = false;
    return;
  }
  if (cameraEmptyHint) cameraEmptyHint.hidden = true;

  for (const cam of latestCameras) {
    const isViewing = selectedCamera && selectedCamera.id === cam.id;

    const li = document.createElement('li');
    li.className = 'camera-row';
    li.dataset.viewing = isViewing ? 'true' : 'false';
    li.addEventListener('click', () => viewCameraInline(cam));

    const info = document.createElement('div');
    info.className = 'camera-info';

    const dot = document.createElement('span');
    dot.className = 'cam-dot';
    dot.dataset.state = cam.isLive ? 'live' : cam.isOpen ? 'open' : 'idle';

    const name = document.createElement('span');
    name.className = 'cam-name';
    name.textContent = cam.name || `Camera ${cam.id}`;
    name.title = name.textContent;

    info.append(dot, name);

    const actions = document.createElement('div');
    actions.className = 'camera-actions';

    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'cam-action-btn';
    viewBtn.dataset.viewing = isViewing ? 'true' : 'false';
    viewBtn.textContent = isViewing ? 'Viewing' : 'View';
    viewBtn.title = `Show ${name.textContent} inside this popup`;
    viewBtn.addEventListener('click', event => {
      event.stopPropagation();
      if (isViewing) {
        closeInlineViewer();
      } else {
        viewCameraInline(cam);
      }
    });

    actions.append(viewBtn);
    li.append(info, actions);
    cameraList.appendChild(li);
  }
}

function renderStatus(status) {
  renderLogs(status?.logs || []);

  if (!isEnabled) {
    renderCameras([]);
    setState('paused', 'LiveKeep is paused', 'Toggle ON in the top right to resume automatic monitoring and reconnecting.');
    return;
  }

  const cameras = Array.isArray(status?.cameras) ? status.cameras : [];

  if (!selectedCamera && !userClosedPreview && cameras.length && status?.streamRunning) {
    const liveCam =
      cameras.find(c => c.isLive) ||
      (lastViewedCameraId ? cameras.find(c => c.id === lastViewedCameraId) : null) ||
      cameras[0];
    if (liveCam) {
      selectedCamera = liveCam;
    }
  } else if (selectedCamera && cameras.length) {
    const refreshed = cameras.find(c => c.id === selectedCamera.id);
    if (refreshed) {
      selectedCamera = refreshed;
      if (previewTabBtn) previewTabBtn.hidden = !selectedCamera.url;
    }
  }

  renderCameras(cameras);

  if (!status || !status.ringTabs) {
    if (cameras.length) {
      setState('idle', 'Ready from any tab', 'Click any saved camera below to view it directly here.');
    } else {
      setState('idle', 'No Ring.com tab detected', 'Open Ring.com once so LiveKeep can cache your cameras locally.');
    }
    return;
  }

  if (status.authRequired) {
    setState('recovering', 'Ring sign-in required', 'Ring is asking to confirm your identity. Open the Ring tab to continue.');
    if (selectedCamera && !userClosedPreview) {
      showInlinePlaceholder(selectedCamera.name, '', {authRequired: true});
    }
    return;
  }

  if (status.streamRunning || (hasLiveFramePainted && selectedCamera && !userClosedPreview)) {
    setState('live', 'Live View is active', `Monitoring ${status.ringTabs} Ring.com tab${status.ringTabs > 1 ? 's' : ''}.`);
    return;
  }

  if (status.cameraOpen || status.reconnectVisible || status.endedState) {
    setState('recovering', 'Recovery in progress', 'Interrupted session detected — LiveKeep is locating and clicking the reconnect button.');
    return;
  }

  setState('idle', 'Waiting for Live View', 'Ring.com is open. Click any camera below to view it directly in this popup.');
}

async function refreshStatus(forceScan = false) {
  if (!isEnabled) {
    stopPreviewLoop();
    hasLiveFramePainted = false;
    if (previewBox) previewBox.hidden = true;
    renderStatus(null);
    return;
  }

  const seqAtStart = viewActionSeq;

  if (forceScan || !hasLiveFramePainted) {
    setState(
      'checking',
      forceScan ? 'Checking & reconnecting…' : 'Checking Live View…',
      'Querying active Ring.com tabs.'
    );
  }
  if (scanBtn) scanBtn.disabled = true;

  let status = null;
  try {
    status = await chrome.runtime.sendMessage({
      type: forceScan ? 'popup-force-scan' : 'popup-get-status'
    });
  } catch (_) {
    status = null;
  }

  renderStatus(status);
  updatePowerUi();

  // If the user explicitly clicked a camera or closed the viewer while status was loading,
  // respect their newer action instead of restarting or closing the loop behind their back.
  if (seqAtStart !== viewActionSeq) return;

  if (selectedCamera && !userClosedPreview && !previewLoopRunning) {
    if (!previewBox || previewBox.hidden) {
      showInlinePlaceholder(selectedCamera.name, `Connecting to ${selectedCamera.name}…`);
    }
    startPreviewLoop();
  } else if (!selectedCamera) {
    stopPreviewLoop();
    hasLiveFramePainted = false;
    if (previewBox) previewBox.hidden = true;
  }
}

function saveSettings(triggerRefresh = true) {
  isEnabled = enabledToggle ? Boolean(enabledToggle.checked) : true;
  updatePowerUi();
  try {
    chrome.storage?.local?.set?.({
      [SETTINGS_KEY]: {
        enabled: isEnabled,
        keepTabActive: keepAwakeToggle ? Boolean(keepAwakeToggle.checked) : true,
        autoReloadOnFreeze: reloadToggle ? Boolean(reloadToggle.checked) : true,
        lastViewedCameraId,
        soundEnabled: savedSoundEnabled
      }
    });
  } catch (_) {}

  if (!triggerRefresh) return;

  if (!isEnabled) {
    stopPreviewLoop();
    hasLiveFramePainted = false;
    clearMicVerifyTimer();
    setMicHintVisible(false);
    if (previewBox) previewBox.hidden = true;
    renderStatus(null);
  } else {
    refreshStatus(false);
  }
}

/** Paints any recent cached live frame immediately (<15ms) while full status loads. */
async function hydrateInstantSnapshot(cachedCameras) {
  if (!isEnabled || userClosedPreview) return;
  const seqAtStart = viewActionSeq;
  try {
    const snap = await chrome.runtime.sendMessage({type: 'popup-fast-snapshot'});
    if (seqAtStart !== viewActionSeq || !isEnabled || userClosedPreview) return;

    const statusCams = Array.isArray(snap?.status?.cameras) && snap.status.cameras.length
      ? snap.status.cameras
      : Array.isArray(cachedCameras)
        ? cachedCameras
        : [];
    if (statusCams.length && !latestCameras.length) {
      latestCameras = statusCams;
    }

    const preview = snap?.preview || null;
    if (preview) {
      const targetId = preview.cameraId || lastViewedCameraId;
      const matchedCam =
        latestCameras.find(c => c.id === targetId) ||
        preview.camera ||
        (targetId ? {id: targetId, name: preview.cameraName || `Camera ${targetId}`, url: ''} : null);

      if (matchedCam && !selectedCamera) {
        selectedCamera = matchedCam;
      }
      if (snap?.status?.logs) {
        renderLogs(snap.status.logs);
      }
      renderCameras(latestCameras);
      applyPreviewFrame(preview, matchedCam?.name || preview.cameraName || 'Live View');
      if (selectedCamera && !previewLoopRunning) {
        startPreviewLoop();
      }
      return;
    }

    if (snap?.status) {
      renderStatus(snap.status);
    }
  } catch (_) {}
}

function initSettings() {
  try {
    chrome.storage?.local?.get?.([SETTINGS_KEY, 'livekeepCachedCameras'], result => {
      const stored = result?.[SETTINGS_KEY];
      const cachedCams = Array.isArray(result?.livekeepCachedCameras) ? result.livekeepCachedCameras : [];
      isEnabled = stored?.enabled !== false;
      lastViewedCameraId = typeof stored?.lastViewedCameraId === 'string' ? stored.lastViewedCameraId : '';
      savedSoundEnabled = typeof stored?.soundEnabled === 'boolean'
        ? stored.soundEnabled
        : stored?.audioMode === 'always';
      mediaState.soundOn = savedSoundEnabled;
      if (enabledToggle) enabledToggle.checked = isEnabled;
      if (keepAwakeToggle) keepAwakeToggle.checked = stored?.keepTabActive !== false;
      if (reloadToggle) reloadToggle.checked = stored?.autoReloadOnFreeze !== false;
      updatePowerUi();
      updateMediaButtons();

      // Instant boot: render cached camera list right away and paint any active live frame (<15ms)
      // without ever auto-opening a new Ring tab behind the user's back.
      if (isEnabled && cachedCams.length) {
        renderCameras(cachedCams);
      }
      hydrateInstantSnapshot(cachedCams);
      refreshStatus(false);
    });
  } catch (_) {
    updatePowerUi();
    updateMediaButtons();
    refreshStatus(false);
  }

  enabledToggle?.addEventListener('change', () => saveSettings(true));
  keepAwakeToggle?.addEventListener('change', () => saveSettings(false));
  reloadToggle?.addEventListener('change', () => saveSettings(false));
}

scanBtn?.addEventListener('click', () => refreshStatus(true));
previewSoundBtn?.addEventListener('click', handleToggleSound);
previewMicBtn?.addEventListener('click', handleToggleMic);
previewTabBtn?.addEventListener('click', focusSelectedInTab);
previewLoginBtn?.addEventListener('click', focusSelectedInTab);
previewCloseBtn?.addEventListener('click', closeInlineViewer);
feedbackBtn?.addEventListener('click', () => {
  if (!feedbackPanel) return;
  const willShow = feedbackPanel.hidden;
  feedbackPanel.hidden = !willShow;
  feedbackBtn.setAttribute('aria-expanded', willShow ? 'true' : 'false');
});
copyEmailBtn?.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(SUPPORT_EMAIL);
  } catch (_) {
    try {
      const ta = document.createElement('textarea');
      ta.value = SUPPORT_EMAIL;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (_) {}
  }
  copyEmailBtn.textContent = 'Copied';
  copyEmailBtn.className = 'pill-btn pill-btn-green';
  setTimeout(() => {
    copyEmailBtn.textContent = 'Copy';
    copyEmailBtn.className = 'pill-btn pill-btn-blue';
  }, 1800);
});
window.addEventListener('pagehide', () => {
  stopPreviewLoop();
  clearMicVerifyTimer();
  try { popupPort?.disconnect(); } catch (_) {}
});

initSettings();
