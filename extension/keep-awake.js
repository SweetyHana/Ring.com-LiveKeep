/**
 * LiveKeep for Ring.com — Background Keep-Awake Script (MAIN World)
 *
 * Runs at document_start on Ring.com pages so background tabs continue reporting
 * themselves as visible and focused. This prevents Ring's 60-second background
 * inactivity pause while leaving regular form input blur events untouched.
 *
 * Controlled live from content.js via localStorage and a CustomEvent so toggling
 * the feature in the popup takes effect immediately without reloading the page.
 */
(() => {
  'use strict';

  const STORAGE_KEY = 'livekeep_keep_tab_active';
  const CONFIG_EVENT = 'livekeep:keep-awake-config';

  /** Reads the persisted toggle state synchronously before Ring's scripts execute. */
  function readInitialEnabled() {
    try {
      const saved = window.localStorage?.getItem?.(STORAGE_KEY);
      if (saved === 'false') return false;
    } catch (_) {}
    return true;
  }

  let enabled = readInitialEnabled();

  // Preserve original Document prototype descriptors so disabling the toggle restores native behavior.
  const docProto = typeof Document !== 'undefined' ? Document.prototype : Object.getPrototypeOf(document);
  const origHiddenDesc = docProto ? Object.getOwnPropertyDescriptor(docProto, 'hidden') : null;
  const origVisDesc = docProto ? Object.getOwnPropertyDescriptor(docProto, 'visibilityState') : null;
  const origWebkitHiddenDesc = docProto ? Object.getOwnPropertyDescriptor(docProto, 'webkitHidden') : null;
  const origWebkitVisDesc = docProto ? Object.getOwnPropertyDescriptor(docProto, 'webkitVisibilityState') : null;
  const origHasFocus = typeof docProto?.hasFocus === 'function' ? docProto.hasFocus : null;

  /** Overrides a Document visibility getter safely while keeping native fallback when disabled. */
  function defineSafeGetter(target, prop, origDesc, spoofValue) {
    if (!target) return;
    try {
      Object.defineProperty(target, prop, {
        configurable: true,
        enumerable: origDesc ? origDesc.enumerable : true,
        get() {
          if (enabled) return spoofValue;
          if (origDesc && typeof origDesc.get === 'function') {
            return origDesc.get.call(this);
          }
          return undefined;
        }
      });
    } catch (_) {}
  }

  defineSafeGetter(docProto, 'hidden', origHiddenDesc, false);
  defineSafeGetter(docProto, 'visibilityState', origVisDesc, 'visible');
  if (origWebkitHiddenDesc) {
    defineSafeGetter(docProto, 'webkitHidden', origWebkitHiddenDesc, false);
  }
  if (origWebkitVisDesc) {
    defineSafeGetter(docProto, 'webkitVisibilityState', origWebkitVisDesc, 'visible');
  }

  if (docProto && origHasFocus) {
    try {
      Object.defineProperty(docProto, 'hasFocus', {
        configurable: true,
        writable: true,
        value: function hasFocus() {
          if (enabled) return true;
          return origHasFocus.call(this);
        }
      });
    } catch (_) {}
  }

  function blockVisibilityEvent(event) {
    if (!enabled) return;
    event.stopImmediatePropagation();
  }

  function blockWindowBlur(event) {
    if (!enabled) return;
    // Only block tab/window-level blur so form inputs and buttons continue working normally.
    if (event.target === window || event.target === document) {
      event.stopImmediatePropagation();
    }
  }

  window.addEventListener('visibilitychange', blockVisibilityEvent, true);
  window.addEventListener('webkitvisibilitychange', blockVisibilityEvent, true);
  window.addEventListener('freeze', blockVisibilityEvent, true);
  window.addEventListener('blur', blockWindowBlur, true);

  document.addEventListener('visibilitychange', blockVisibilityEvent, true);
  document.addEventListener('webkitvisibilitychange', blockVisibilityEvent, true);
  document.addEventListener('freeze', blockVisibilityEvent, true);

  // Live toggle synchronization from content.js (ISOLATED world) without needing a page reload.
  window.addEventListener(CONFIG_EVENT, event => {
    const next = event?.detail?.enabled;
    if (typeof next === 'boolean') {
      enabled = next;
    }
  });
})();
