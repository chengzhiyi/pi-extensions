# `@chengzhiyi/pi-companion`

Character-agnostic, local-first 3D voice companion plugin (Hosted v2) for `pi-webapp`.

## Capabilities

- **Swappable 3D Avatar Packs (`pi-avatar/v1`)**: Ships with a lightweight procedural default orb and supports zero-code loading of user-supplied `.vrm` models or `.glb` + `avatar.json` avatar packs stored in global or workspace `avatars/` directories (with IndexedDB binary caching for instant startup).
- **Floating Desktop & Web Overlay**:
  - Runs as a transparent, click-through desktop companion window in the `pi` desktop app (or a draggable floating overlay in the browser) with zero-chrome idle presentation.
  - Supports **mini / compact / standard** sizing (via dock button, quick-settings popover, or `Ctrl`/`⌘` + scroll), hover micro-dock, and global wake shortcut (`Alt+Space` by default in desktop mode).
- **Dual-Track Low-Latency Voice**:
  - **Realtime Track (Track A)**: Connects through the host `voice.broker` loopback WebSocket relay (Gemini Live on Google AI Studio / Vertex AI, keeping raw API keys strictly server-side) with server-side semantic VAD, `< 10 ms` `AudioWorklet` RingBuffer barge-in, in-call mute, `dispatch_to_agent` background handoff, and automatic reconnection with `sessionResumption` / `goAway` handling plus a response watchdog when silence produces no server reply.
  - **Streaming Fallback (Track B)**: Works with any Pi chat model via adaptive energy VAD, host-brokered STT, concurrent clause-level TTS prefetch, and local browser Web Speech fallback.
- **Live Emotion & Lip-Sync**: Driven automatically by host `session.events` (`idle`, `thinking`, `working_*`, `waiting_user`, `error`), procedural motion/gaze physics, power-aware `0 / 15 / 30 / 60 fps` scheduling, and live playback RMS lip-sync.

## Requirements & Privacy

- Requires `pi-webapp` with Hosted v2 capabilities (`ui.overlay`, `session.events`, `voice.broker`, `browser.media`, `browser.wasm`).
- **BYOK Credentials**: Reuses model API keys already configured in `pi-webapp` on the local host; raw API keys are never exposed to the plugin iframe.
- **Explicit Microphone Permission**: Audio capture only starts when you explicitly initiate a voice call and grant microphone access.
- **100% Bundled Frontend Assets**: Three.js and plugin UI assets are bundled offline under `dist/` with strict CSP compliance and zero external CDN requests.
