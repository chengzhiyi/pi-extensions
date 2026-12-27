# Contributing to pi-extensions

Thanks for helping improve `pi-extensions`. Small, focused pull requests are easiest to review and ship.

## Before you start

- **Bug fixes and small improvements:** open a pull request directly against `alpha`.
- **New plugins, protocol changes, or large refactors:** open an issue first to align on the contract and scope.
- **Zero host intrusion:** plugins must integrate through `@chengzhiyi/pi-web-protocol` and `package.json#piWebapp` without requiring single-plugin special cases in `pi-webapp`.

## Setup

Requires **Node.js 22.19+** and **pnpm 10.18.1**.

```bash
git clone https://github.com/chengzhiyi/pi-extensions.git
cd pi-extensions
pnpm install
pnpm build
```

To test a plugin interactively against a local `pi-webapp` checkout in a sibling directory, see [Local development](README.md#local-development).

## Branches

- Branch from `alpha` and open your pull request targeting **`alpha`**.
- `main` is the release branch promoted from `alpha`; pushing to `main` triggers automated npm publishing via `.github/workflows/ci.yml`.
- Name branches by intent, such as `fix/sheets-formula-lock` or `feat/3d-camera-preset`.

## Hard invariants

- **Strict offline CSP:** every Hosted v2 browser asset (JS, CSS, WASM, fonts) must be bundled under the package's `dist/` and listed in `resources.json` with verified SHA-256 digests. No runtime CDN fetches and no `eval` / `new Function` on agent paths.
- **Open-source dependency hygiene:** do not introduce proprietary, unlicensed, or incompatible dependencies into MIT/Apache-2.0 bundles. Update `THIRD-PARTY-NOTICES.txt` / `NOTICE.txt` when bundling third-party code.
- **Public-repo hygiene:** never commit local machine paths (such as `/Users/<name>/...`), tokens, or private repository references.

## Verification before pushing

Run the same checks that CI enforces:

```bash
pnpm check
pnpm test
pnpm build
pnpm pack:check
node scripts/knowledge-guard.mjs --check
```

If you changed a package with browser or CSP tests (for example `@chengzhiyi/pi-3d`, `@chengzhiyi/pi-excalidraw`, `@chengzhiyi/pi-pencil`, `@chengzhiyi/pi-sheets`, or `@chengzhiyi/pi-docs`), run that package's `test:csp` script as well.

If you added or updated frontmatter in `docs/*.md`, regenerate `INDEX.md`:

```bash
node scripts/knowledge-guard.mjs --write
```

## Commits and pull request titles

Use [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<optional scope>): <imperative summary>
```

Examples:

- `fix(sheets): preserve formula cache on partial patch`
- `docs(plan-mode): translate package README to English`
- `feat(protocol): add optional workspaceAssetBase field`

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
