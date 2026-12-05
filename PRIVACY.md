# Privacy Policy — LiveKeep for Ring.com

*Applies to: LiveKeep for Ring.com v1.0 Stable (1.0.0)*

> **Summary:** LiveKeep works entirely locally in your browser. It does not send Ring.com video, audio, account credentials, cookies, or browsing data to the developer or any third party.

## Data the extension accesses

To provide its single purpose, LiveKeep runs only on `ring.com` and Ring-owned subdomains declared in the extension manifest. It reads limited page state needed to keep Live View active, list your Ring cameras for quick switching, control Ring’s on-page sound and microphone buttons when you click them in the popup, and detect interrupted sessions (such as camera names/IDs already loaded on the page, reconnect button labels, recovery dialogs, and HTML video-element playback state).

When the extension popup is open while a Live View tab is active, LiveKeep may locally render a low-resolution preview frame directly from the tab’s `<video>` element into the popup UI. All processing stays strictly inside your browser.

LiveKeep does not record or transmit video frames or audio content, does not read passwords or authentication cookies, and does not create or require an external account. Microphone talkback on Ring.com is automatically turned off whenever the popup closes.

## Collection, storage, and sharing

The extension does not transmit any page data, preview frames, or personal information to the developer. It does not use analytics, advertising, telemetry, remote logging, or a remote backend. It does not sell or share user data with third parties.

Local preferences (such as the master enable/pause switch, synchronized local camera names/IDs, your saved Sound ON/Muted preference, “Keep tab always active”, and “Auto-reload on freeze” toggles) are saved strictly in your browser via `chrome.storage.local` and synchronized locally to Ring.com page storage for instant startup. Diagnostic log entries and in-popup preview frames remain in memory only and are discarded immediately when the popup or tab closes.

## Permissions

- **Ring.com host access (`https://ring.com/*`, `https://*.ring.com/*`):** required to keep Ring.com Live View active in background tabs, detect recovery dialogs, render local preview frames, toggle Ring’s on-page sound/microphone buttons when clicked, and activate the reconnect control on your behalf.
- **Alarms (`alarms`):** used as a lightweight watchdog so the extension can periodically re-check Ring.com Live View state, including while the Ring tab is in the background.
- **Scripting (`scripting`):** used exclusively on declared Ring.com hosts to dispatch packaged click events in the page context and as a recovery fallback if the content script is unavailable. The extension never downloads or executes remote code.
- **Storage (`storage`):** used solely to save your local extension settings in `chrome.storage.local`.

## Changes

If LiveKeep’s data practices change, this policy and the Chrome Web Store privacy disclosures will be updated before a new version is distributed.

## Contact

Support & feedback: [hanagoetze@gmail.com](mailto:hanagoetze@gmail.com)

---

*Ring and Amazon names are used solely to describe compatibility. This extension is an unofficial community project and is not affiliated with, endorsed by, or sponsored by Ring or Amazon.*
