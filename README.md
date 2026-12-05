# LiveKeep for Ring.com (`v1.0 Stable`)

**LiveKeep for Ring.com** is a lightweight, 100% local Chrome extension (Manifest V3) that keeps Ring.com Live View sessions active, automatically reconnects interrupted streams, and lets you preview, listen, and talk directly from the extension popup.

- **Current release:** `v1.0 Stable` (`1.0.0`)
- **Minimum Chrome version:** Chrome 111+
- **Privacy Policy:** [https://sweetyhana.github.io/Ring.com-LiveKeep/privacy.html](https://sweetyhana.github.io/Ring.com-LiveKeep/privacy.html) (source: [`PRIVACY.md`](./PRIVACY.md) / [`docs/privacy.html`](./docs/privacy.html))

---

## Features

- **No 1-minute background pause:** Keeps Ring.com tabs reporting active visibility while you work in other tabs (optional toggle: *Keep tab always active*).
- **Automatic stream reconnect:** Detects Ring Live View timeout dialogs across 6 languages (EN, DE, FR, ES, IT, NL) and clicks reconnect automatically.
- **Freeze recovery:** Optional *Auto-reload on freeze* watchdog recovers stuck or empty `<video>` streams if a reconnect dialog becomes unresponsive.
- **Inline 16:9 popup viewer:** Open any cached Ring camera silently in a background tab and preview it live inside the extension popup without switching tabs or opening extra windows.
- **Persistent audio & auto-off microphone:** Saves your Sound ON / Muted state locally across sessions, locks Sound ON while speaking, and automatically turns the microphone off the instant the popup closes.
- **Toolbar status badge & instant toggle:** Pause or resume LiveKeep with one click from the popup header.

---

## Repository Contents

```text
.
├── extension/                    # Unpacked Chrome extension (Manifest V3, v1.0.0)
│   ├── manifest.json
│   ├── keep-awake.js             # MAIN-world document_start visibility guard
│   ├── content.js                # Reconnect detection, camera discovery, media controls & local preview
│   ├── service-worker.js         # Watchdog alarm, camera cache, MAIN-world click bridge & popup port
│   ├── popup.html                # Extension popup UI
│   ├── popup.css                 # Light & dark theme styling
│   ├── popup.js                  # Popup state, live preview polling & controls
│   ├── privacy.html              # Bundled privacy policy
│   └── icons/                    # 16, 32, 48, and 128 px PNG icons
├── docs/
│   └── privacy.html              # GitHub Pages privacy policy (v1.0 Stable)
├── livekeep-for-ring-v1.0.0.zip  # Ready-to-upload Chrome Web Store / release package
├── PRIVACY.md                    # Markdown privacy policy
└── README.md
```

---

## Manual Installation (Developer Mode)

1. Clone or download this repository (or extract `livekeep-for-ring-v1.0.0.zip`).
2. Open `chrome://extensions/` in Google Chrome.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the `extension/` folder.
5. Sign in to [ring.com](https://ring.com) and click the **LiveKeep** toolbar icon.

---

## Permissions & Privacy

LiveKeep runs **100% locally in your browser** — zero analytics, zero tracking, zero external servers, and zero remote code.

| Permission | Purpose |
| --- | --- |
| `https://ring.com/*`, `https://*.ring.com/*` | Keep Live View active, detect reconnect dialogs, discover cameras already loaded on the page, render local popup preview frames, and toggle Ring's on-page sound/mic buttons. |
| `alarms` | Lightweight 30-second watchdog to check open Ring.com Live View tabs in the background. |
| `scripting` | Dispatch packaged MAIN-world click events on Ring.com controls and recover tabs where the content script has not yet initialized. |
| `storage` | Store local user settings and camera names strictly in `chrome.storage.local`. |

---

## Support & Feedback

- **Email:** [hanagoetze@gmail.com](mailto:hanagoetze@gmail.com)
- **Support the project:** [Buy Me a Coffee](https://buymeacoffee.com/hanagoetzem)

*Disclaimer: LiveKeep is an unofficial community project and is not affiliated with, endorsed by, or sponsored by Ring or Amazon.*
