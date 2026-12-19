import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readPublishedPackage } from './release.mjs';
import { readWorkspace } from './workspace.mjs';

/** Existing packages use OIDC; new names require an explicit one-shot staging run and scoped token. */
export async function publishingReadiness(names, { lookup = readPublishedPackage, hasToken = false, stageNewPackages = false } = {}) {
  const results = await Promise.all(names.map(async name => ({ name, published: Boolean(await lookup(name)) })));
  const publishable = results.filter(item => item.published).map(item => item.name);
  const missing = results.filter(item => !item.published).map(item => item.name);
  const staging = missing.length > 0 && Boolean(hasToken) && Boolean(stageNewPackages);
  const ready = publishable.length > 0 || staging;
  return { ready, publishable, missing, staging };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const packages = await readWorkspace(process.cwd());
  const stageNewPackages = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && process.env.CI_STAGE_NEW_PACKAGES === 'true';
  const { ready, publishable, missing, staging } = await publishingReadiness(packages.map(pkg => pkg.manifest.name), {
    hasToken: Boolean(process.env.NPM_TOKEN),
    stageNewPackages,
    // Treat placeholder-only names as uninitialized so they never block already-published packages.
    lookup: name => readPublishedPackage(name, fetch, { onPlaceholder: () => null }),
  });
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `ready=${ready}\nstaging=${staging}\n`);
  }
  if (missing.length > 0 && !staging) {
    const scope = ready
      ? `Continuing publication for initialized packages (${publishable.join(', ')}); skipping uninitialized packages: ${missing.join(', ')}.`
      : `npm publication is waiting for first-package setup: ${missing.join(', ')}. No initialized packages are ready to publish.`;
    const message = `${scope} Inspect npm Staged Packages and previous release artifacts before retrying. A new name requires a scoped NPM_TOKEN and an explicit workflow_dispatch with stage_new_packages=true. CI stages the exact archive for human 2FA promotion; it does not directly publish a new name. After promotion configure Trusted Publishing and resume CI without the staging flag.`;
    console.log(`::warning::${message}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      const heading = ready ? '### npm partial initialization notice' : '### npm initialization required';
      const detail = [
        heading,
        '',
        message,
        '',
        `- **Initialized (proceeding)**: ${publishable.length ? publishable.map(n => `\`${n}\``).join(', ') : '_none_'}`,
        `- **Awaiting first-package setup (skipped)**: ${missing.map(n => `\`${n}\``).join(', ')}`,
        '',
      ].join('\n');
      await appendFile(process.env.GITHUB_STEP_SUMMARY, detail);
    }
  }
}
