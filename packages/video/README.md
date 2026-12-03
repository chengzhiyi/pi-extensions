# @chengzhiyi/pi-video

Video for [pi-webapp](https://github.com/chengzhiyi/pi-webapp), made with [OpenFilm](https://github.com/openfilm/openfilm): the agent makes a film, you adjust it by hand in OpenFilm Studio inside the Video panel, and the agent keeps improving it without losing your changes.

This is not an editor of its own. A film is a folder in your workspace: `film.html` (tracks of clips) plus pages that draw any moment `t`. The agent writes them with its ordinary file tools. Studio shows the same folder, and every change you make there is written into `film.html` at once. When the agent writes the file again, Studio merges its write with your edits, and yours win where both changed the same thing.

## What you need

- pi-webapp with hosted plugin capabilities `jobs` and `browser.frames`.
- **ffmpeg** (and ffprobe) on this computer:
  - macOS: `brew install ffmpeg`
  - Debian/Ubuntu: `sudo apt install ffmpeg`
  - Windows: `winget install ffmpeg`
- About 130 MB on first use. pi-webapp downloads OpenFilm (a pinned version, checked against its published hash) and the headless Chromium that films are drawn in. The Video panel asks before it starts.

## Agent tools

| Tool | What it does |
|---|---|
| `video_open` | Create or open a film folder and show it in the Video panel |
| `video_look` | Check the film and see it: a contact sheet image, sound and loudness, and what you changed in Studio |
| `video_render` | Start rendering to MP4 (in the background) |
| `video_job` | Progress, then the file, of a render |
| `video_manual` | OpenFilm's own manual and skills for agents |

The agent never sees Studio's address or key. It is told to read `film.html` right before changing it, keep your `overrides`, positions and trims, leave `locked` tracks alone, and edit captions line by line.

## Good to know

- **Appearance:** inside Pi WebApp, Studio follows Pi's Chinese/English and light/dark settings without reopening the film. The Video panel uses Pi's colors. Standalone Studio keeps its own preferences.
- **Start a film:** the first card opens a blank, automatically named Studio project. **Prompt starters** fill Pi's own composer without sending; edit the brief and send it when ready. The finished draft appears in the workspace's film library. Generation needs a chat model with workspace file tools.
- **Switch films:** close and reopen the Pi Video tab to return to the workspace's film list.
- **Studio has to be running to protect your edits.** pi-webapp runs its own Studio (separate from any OpenFilm you run yourself) for as long as pi-webapp runs. It has Studio take in the agent's writes before every look and render.
- **Caption edits** (`.vtt`) made in Studio are not protected by Studio yet. The agent is told to edit them line by line.
- **Rendering takes a few times the film's length** (a 60 s 1080p film: about 2–3 minutes on Apple silicon). Renders show in the panel and can be cancelled.
- **Chinese and other CJK text:** the agent is asked to bundle a font in the film's `assets/` so the film looks the same on every computer.
- **Mirrors:** set `PI_WEBAPP_TOOLCHAIN_REGISTRY` (an npm registry mirror), `PI_WEBAPP_BROWSER_DOWNLOAD_HOST` (Playwright's browser mirror), or `PI_WEBAPP_TOOLCHAIN_TARBALLS` (a folder of the pinned tarballs, for offline installs) before starting pi-webapp. The published hash still decides.

OpenFilm is MIT-licensed; "OpenFilm" and its logo are trademarks of their owner. This plugin is not affiliated with OpenFilm.

## Development

```sh
node scripts/build.mjs           # dist/ + resources.json (no bundler, no dependencies)
node --test test/*.test.mjs      # runtime against a fake host broker
pnpm pack --pack-destination ../../artifacts
```

End-to-end tests live in pi-webapp (`test/hosted-video-*.test.ts`, `test/browser/hosted-video-mount.spec.ts`). Design: [`docs/pi-video-plan.md`](../../docs/pi-video-plan.md); feasibility results: [`SPIKE.md`](SPIKE.md).
