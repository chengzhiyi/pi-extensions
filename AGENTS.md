# pi-extensions Agent Guide (L0)

Public monorepo for `@chengzhiyi/pi-web-protocol` and zero-intrusion official `pi-webapp` plugins (`plan-mode`, `excalidraw`, `pencil`, `video`, `sheets`, `3d`, `docs`, `companion`, `canvas`).

## Hard Invariants

1. **Zero host intrusion**: Never add or rely on single-plugin special-casing in `pi-webapp` host core; extend `@chengzhiyi/pi-web-protocol` generically and declare capabilities via `package.json#piWebapp`.
2. **Strict `HOSTED_FRAME_CSP` offline bundling**: Bundle all browser JS, CSS, WASM, and fonts locally under each package's `dist/` (`resources.json` verified). Zero external CDNs, zero unreviewed outbound network, and zero `eval` / `new Function` on agent paths.
3. **Verification gates**: Run `pnpm check`, `pnpm test`, `pnpm build`, and `pnpm pack:check` before concluding any code change.
4. **Integration (`alpha`) vs Release (`main`) boundary**: Routine PRs target `alpha` (runs full CI verification without publishing to npm; eligible for auto-merge once review and CI pass). Pushing or promoting `alpha -> main` runs `.github/workflows/ci.yml` npm OIDC auto-publish for updated packages (new package names follow staged first-publication + human 2FA promotion). Direct unreviewed merges to `main` are disallowed; promote via the guarded `alpha -> main` Release Train.
5. **QA-with-Code**: Any change to `@chengzhiyi/pi-web-protocol`, `packages/*/src`, or `piWebapp` manifests MUST update corresponding unit tests and cross-repo `pi-qa` coverage (`05-plugins-e2e`, `07-plugin-deep-workflows`, `08-hosted-lifecycle-pack`, `13-peers-selection-onboarding-blender`).
6. **Public-repo hygiene**: Never commit host user paths (`/Users/<name>/`, `/home/<name>/`), private repo references, or tokens/credentials.

## Progressive Knowledge Routing (L1–L3)

| Layer | Purpose | Entry |
| :--- | :--- | :--- |
| **L1 Index** | Auto-generated L2 routing table with trigger keywords | [`INDEX.md`](INDEX.md) |
| **L1 Overview** | Package inventory, joint dev with `../pi-webapp`, release & lifecycle guide | [`README.md`](README.md) |
| **L1 Protocol** | `@chengzhiyi/pi-web-protocol` Hosted v2 & Web v1 contract | [`packages/protocol/README.md`](packages/protocol/README.md) |
| **L2 Active Docs** | Architecture ADRs, plugin plans & staged first-publication runbook | [`docs/`](docs/) (`INDEX.md` lists active docs) |
| **L3 Archive & Specs** | Historical snapshots & design specs (excluded from L1 `INDEX.md`) | [`docs/archive/`](docs/archive/) · [`docs/superpowers/`](docs/superpowers/) |

## Knowledge Guard

- Regenerate `INDEX.md` after adding or editing L2 `docs/*.md` frontmatter: `node scripts/knowledge-guard.mjs --write`
- Verify L0 budget (`<= 80` lines), `INDEX.md` sync, relative links, and public-repo leak checks: `node scripts/knowledge-guard.mjs --check`
