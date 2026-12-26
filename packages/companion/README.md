# `@chengzhiyi/pi-companion`

Character-agnostic, local-first 3D voice companion plugin (Hosted v2) for `pi-webapp`.

## Capabilities
- **Swappable 3D Avatar Packs**: Built-in lightweight procedural orb plus zero-code loading of user-supplied `.vrm` models or `.glb` + `avatar.json` packs stored in your workspace `avatars/` directory.
- **Adaptive Power & FPS**: Dynamic `0 / 15 / 30 / 60 fps` render scheduling, DPR cap (`<= 1.5`), and full GPU geometry/material/texture disposal on avatar hot-swap.
- **Dual-Track Low-Latency Voice**:
  - **Realtime Track**: Uses `voice.broker` ephemeral tokens (Gemini Live / OpenAI Realtime) with `dispatch_to_agent` handoff to Pi and `< 50 ms` `AudioWorklet` RingBuffer barge-in.
  - **Streaming Track**: Works with any Pi chat model via VAD + STT + clause-level streaming TTS + local fallback.
- **Emotion & Lip-Sync**: Driven automatically by host `session.events` (`idle`, `thinking`, `working`, `waiting_user`, `error`) and live playback audio RMS.
