#!/usr/bin/env node
/**
 * Reproducible verification & baseline benchmark for `@chengzhiyi/pi-3d` character animation architecture.
 *
 * Usage:
 *   node --experimental-transform-types scripts/animation-baseline-check.mjs
 *   node --experimental-transform-types scripts/animation-baseline-check.mjs --render-dir /tmp/pi3d-anim-verify
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, cpus, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  evaluateCharacterAnimationAt,
  validateSceneAnimation,
} from '../src/contract/animation.ts';
import {
  createInvalidAnimationFixture,
  createNeutralBipedContactScene,
} from '../src/contract/animation-samples.ts';
import { vec3Dist } from '../src/contract/rig.ts';

const args = process.argv.slice(2);
let renderDir = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--render-dir' && args[i + 1]) {
    renderDir = resolve(args[i + 1]);
    i++;
  }
}

const FPS = 25;
const DURATION_SEC = 3.0;
const TOTAL_FRAMES = Math.round(DURATION_SEC * FPS); // 75 frames
const PROPORTIONS = ['compact', 'tall'];

const memStart = process.memoryUsage();
const tFirstStart = performance.now();

const compactAfter = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
const firstEval = evaluateCharacterAnimationAt(compactAfter, { frameIndex: 40, fps: FPS, traceStages: true });
const firstEvalMs = performance.now() - tFirstStart;
assert.equal(firstEval.ok, true);

const proportionReports = {};
let totalJointSamples = 0;

for (const proportion of PROPORTIONS) {
  const beforeDoc = createNeutralBipedContactScene({ proportion, includeContactIk: false });
  const afterDoc = createNeutralBipedContactScene({ proportion, includeContactIk: true });
  const rigId = afterDoc.animation.rigs[0].id;
  const jointCount = afterDoc.animation.rigs[0].joints.length;

  // Sequential 25 fps sampling
  const tSeqStart = performance.now();
  const seqFrames = [];
  for (let f = 0; f < TOTAL_FRAMES; f++) {
    seqFrames.push(evaluateCharacterAnimationAt(afterDoc, { frameIndex: f, fps: FPS, traceStages: true }));
  }
  const seqMs = performance.now() - tSeqStart;

  // Deterministic out-of-order sampling
  const tShufStart = performance.now();
  let maxSeqVsShuffledMm = 0;
  for (let i = 0; i < TOTAL_FRAMES; i++) {
    const f = (i * 29 + 17) % TOTAL_FRAMES;
    const rand = evaluateCharacterAnimationAt(afterDoc, { frameIndex: f, fps: FPS, traceStages: true });
    for (const [jid, poseA] of Object.entries(seqFrames[f].rigs[rigId].joints)) {
      const poseB = rand.rigs[rigId].joints[jid];
      const mm = vec3Dist(poseA.worldPositionM, poseB.worldPositionM) * 1000;
      if (mm > maxSeqVsShuffledMm) maxSeqVsShuffledMm = mm;
    }
  }
  const shufMs = performance.now() - tShufStart;
  totalJointSamples += TOTAL_FRAMES * jointCount;

  // Before (keyframe-only) vs After (keyframe -> IK -> contact) metrics across contact window [1.16s..2.12s]
  let beforeMaxContactErrMm = 0;
  let afterMaxContactErrMm = 0;
  let maxBoneDriftMm = 0;
  let engagedFrames = 0;
  for (let f = 0; f < TOTAL_FRAMES; f++) {
    const afterRig = seqFrames[f].rigs[rigId];
    maxBoneDriftMm = Math.max(maxBoneDriftMm, afterRig.maxBoneLengthDriftM * 1000);
    const contact = afterRig.contacts[0];
    if (contact.phase === 'contact') {
      engagedFrames += contact.engaged ? 1 : 0;
      afterMaxContactErrMm = Math.max(afterMaxContactErrMm, (contact.distanceM ?? 0) * 1000);
      const beforeEval = evaluateCharacterAnimationAt(beforeDoc, { frameIndex: f, fps: FPS, traceStages: false });
      const beforeWrist = beforeEval.rigs[rigId].joints.wrist_r.worldPositionM;
      const errBefore = vec3Dist(beforeWrist, contact.targetWorldM) * 1000;
      beforeMaxContactErrMm = Math.max(beforeMaxContactErrMm, errBefore);
    }
  }

  assert.ok(maxSeqVsShuffledMm <= 1.0, `${proportion} seq vs shuffled exceeded 1 mm: ${maxSeqVsShuffledMm}`);
  assert.ok(afterMaxContactErrMm <= 1.0, `${proportion} contact error exceeded 1 mm: ${afterMaxContactErrMm}`);
  assert.ok(maxBoneDriftMm < 0.01, `${proportion} bone length drift exceeded 0.01 mm: ${maxBoneDriftMm}`);

  proportionReports[proportion] = {
    rigId,
    jointCount,
    frames: TOTAL_FRAMES,
    fps: FPS,
    seqEvalMs: Number(seqMs.toFixed(3)),
    shuffledEvalMs: Number(shufMs.toFixed(3)),
    maxSeqVsShuffledDeltaMm: Number(maxSeqVsShuffledMm.toFixed(6)),
    maxBoneLengthDriftMm: Number(maxBoneDriftMm.toFixed(6)),
    contactWindowFrames: engagedFrames,
    beforeKeyframeOnlyMaxTargetErrorMm: Number(beforeMaxContactErrMm.toFixed(3)),
    afterIkContactMaxTargetErrorMm: Number(afterMaxContactErrMm.toFixed(6)),
  };
}

// Verify 4 negative/degradation cases & strict non-mutation
const negativeChecks = {};
for (const kind of ['missing-wrist', 'invalid-unit', 'parent-cycle', 'unknown-version']) {
  const raw = createInvalidAnimationFixture(kind);
  const beforeJson = JSON.stringify(raw);
  const val = validateSceneAnimation(raw);
  const ev = evaluateCharacterAnimationAt(raw, { frameIndex: 40, fps: FPS });
  const mutated = JSON.stringify(raw) !== beforeJson;
  assert.equal(mutated, false, `Input mutated on ${kind}`);
  negativeChecks[kind] = {
    ok: val.ok,
    errorCodes: val.errors.map((e) => e.code),
    capabilityGapCodes: val.capabilityGaps.map((g) => g.code),
    evalOk: ev.ok,
    inputMutated: mutated,
  };
}

const memEnd = process.memoryUsage();
const report = {
  environment: {
    node: process.version,
    platform: `${platform()}/${arch()}`,
    cpu: cpus()[0]?.model ?? 'unknown',
  },
  sampleScale: {
    proportions: PROPORTIONS.length,
    fps: FPS,
    durationSec: DURATION_SEC,
    framesPerProportion: TOTAL_FRAMES,
    totalJointSamples,
  },
  timingAndMemory: {
    firstEvalMs: Number(firstEvalMs.toFixed(3)),
    heapUsedStartMb: Number((memStart.heapUsed / (1024 * 1024)).toFixed(2)),
    heapUsedEndMb: Number((memEnd.heapUsed / (1024 * 1024)).toFixed(2)),
    heapDeltaMb: Number(((memEnd.heapUsed - memStart.heapUsed) / (1024 * 1024)).toFixed(2)),
    rssEndMb: Number((memEnd.rss / (1024 * 1024)).toFixed(2)),
  },
  proportions: proportionReports,
  negativeChecks,
};

// Optional headless WebGL parity + visual contact sheet + playable MP4 generation
if (renderDir) {
  await mkdir(renderDir, { recursive: true });
  const pkgRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const engineJsPath = resolve(pkgRoot, 'dist/stage-engine.js');
  const { readFile } = await import('node:fs/promises');
  const { chromium } = await import('@playwright/test');
  const engineBytes = await readFile(engineJsPath);

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/stage-engine.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(engineBytes);
      return;
    }
    if (url.pathname === '/harness.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body style="margin:0;background:#0f172a;overflow:hidden">
        <div id="stage" style="width:640px;height:360px"></div>
        <script type="module">
          import { Stage3DEngine, normalizeScene } from '/stage-engine.js';
          const stage = document.getElementById('stage');
          const engine = new Stage3DEngine(stage, { autoStartLoop: false });
          const canvas = stage.querySelector('canvas');
          const out = document.createElement('canvas');
          const ctx = out.getContext('2d');
          window.__runScene = async ({ scene, width, height, frames, fps, jointObjIds, capturePngFrames }) => {
            stage.style.width = width + 'px';
            stage.style.height = height + 'px';
            out.width = width;
            out.height = height;
            const doc = normalizeScene(scene);
            engine.applyDocument(doc, false);
            await engine.waitReady();
            const positionsByFrame = {};
            const pngs = [];
            for (const f of frames) {
              engine.renderDeterministicFrame(f / fps, width, height, { hideGrid: false });
              positionsByFrame[f] = engine.getObjectWorldPositions(jointObjIds);
              if (capturePngFrames) {
                ctx.clearRect(0, 0, width, height);
                ctx.drawImage(canvas, 0, 0, width, height);
                pngs.push({ frame: f, data: out.toDataURL('image/png').slice('data:image/png;base64,'.length) });
              }
            }
            return { positionsByFrame, pngs };
          };
          window.__stitchPair = async (leftB64, rightB64, leftLabel, rightLabel, w, h) => {
            const load = (b64) => new Promise((res, rej) => {
              const img = new Image();
              img.onload = () => res(img);
              img.onerror = rej;
              img.src = 'data:image/png;base64,' + b64;
            });
            const [a, b] = await Promise.all([load(leftB64), load(rightB64)]);
            const pad = 12, labelH = 28;
            const c = document.createElement('canvas');
            c.width = w * 2 + pad * 3;
            c.height = h + labelH + pad * 2;
            const cx = c.getContext('2d');
            cx.fillStyle = '#0b1120';
            cx.fillRect(0, 0, c.width, c.height);
            cx.drawImage(a, pad, pad, w, h);
            cx.drawImage(b, pad * 2 + w, pad, w, h);
            cx.fillStyle = '#1e293b';
            cx.fillRect(pad, pad + h, w, labelH);
            cx.fillRect(pad * 2 + w, pad + h, w, labelH);
            cx.fillStyle = '#f8fafc';
            cx.font = '600 14px ui-monospace, Menlo, monospace';
            cx.textBaseline = 'middle';
            cx.fillText(leftLabel, pad + 10, pad + h + labelH * 0.5);
            cx.fillText(rightLabel, pad * 2 + w + 10, pad + h + labelH * 0.5);
            return c.toDataURL('image/png').slice('data:image/png;base64,'.length);
          };
          window.__ready = true;
        </script>
      </body></html>`);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const launchArgs = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
        : {}),
      args: launchArgs,
    });
  } catch (err) {
    if (!process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && /Executable doesn't exist/i.test(String(err))) {
      browser = await chromium.launch({
        headless: true,
        channel: 'chrome',
        args: launchArgs,
      });
    } else {
      throw err;
    }
  }

  const webglParity = {};
  const artifacts = [];
  try {
    const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
    await page.goto(`http://127.0.0.1:${port}/harness.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => Boolean(window.__ready));

    const allFrames = Array.from({ length: TOTAL_FRAMES }, (_, i) => i);
    const shuffledSampleFrames = [60, 10, 40, 25, 0, 52, 74, 35, 18];

    for (const proportion of PROPORTIONS) {
      const beforeScene = createNeutralBipedContactScene({ proportion, includeContactIk: false });
      const afterScene = createNeutralBipedContactScene({ proportion, includeContactIk: true });
      const rig = afterScene.animation.rigs[0];
      const jointObjIds = rig.joints.map((j) => j.sceneObjectId);

      // 1. Render full 75-frame 25fps sequence for After + verify Node vs Three.js WebGL parity
      const afterRun = await page.evaluate(
        (payload) => window.__runScene(payload),
        { scene: afterScene, width: 640, height: 360, frames: allFrames, fps: FPS, jointObjIds, capturePngFrames: true },
      );
      const shuffledRun = await page.evaluate(
        (payload) => window.__runScene(payload),
        { scene: afterScene, width: 640, height: 360, frames: shuffledSampleFrames, fps: FPS, jointObjIds, capturePngFrames: false },
      );

      let maxNodeVsWebglMm = 0;
      let maxWebglSeqVsShufMm = 0;
      for (const f of shuffledSampleFrames) {
        const nodeEv = evaluateCharacterAnimationAt(afterScene, { frameIndex: f, fps: FPS, traceStages: false });
        const webglSeq = afterRun.positionsByFrame[f];
        const webglShuf = shuffledRun.positionsByFrame[f];
        for (const j of rig.joints) {
          const nPos = nodeEv.rigs[rig.id].joints[j.id].worldPositionM;
          const wSeq = webglSeq[j.sceneObjectId];
          const wShuf = webglShuf[j.sceneObjectId];
          maxNodeVsWebglMm = Math.max(maxNodeVsWebglMm, vec3Dist(nPos, wSeq) * 1000);
          maxWebglSeqVsShufMm = Math.max(maxWebglSeqVsShufMm, vec3Dist(wSeq, wShuf) * 1000);
        }
      }
      assert.ok(maxNodeVsWebglMm <= 1.0, `Node vs WebGL delta > 1mm for ${proportion}: ${maxNodeVsWebglMm}`);
      assert.ok(maxWebglSeqVsShufMm <= 1.0, `WebGL seq vs shuffled delta > 1mm for ${proportion}: ${maxWebglSeqVsShufMm}`);

      // 2. Render keyframe-only "before" at peak contact frame 40 (t = 1.6s) for same-camera comparison
      const beforePeak = await page.evaluate(
        (payload) => window.__runScene(payload),
        { scene: beforeScene, width: 640, height: 360, frames: [40], fps: FPS, jointObjIds, capturePngFrames: true },
      );
      const afterPeakB64 = afterRun.pngs[40].data;
      const compareB64 = await page.evaluate(
        ([l, r, ll, rl]) => window.__stitchPair(l, r, ll, rl, 640, 360),
        [
          beforePeak.pngs[0].data,
          afterPeakB64,
          `BEFORE (Keyframe-only) · ${proportion} @ t=1.60s (f40)`,
          `AFTER (Stage 0-2 IK+Contact) · ${proportion} @ t=1.60s (f40)`,
        ],
      );
      const cmpPath = join(renderDir, `${proportion}-before-vs-after-f40.png`);
      await writeFile(cmpPath, Buffer.from(compareB64, 'base64'));
      artifacts.push(cmpPath);

      // 3. Encode playable 25fps MP4 clip if ffmpeg is installed
      const frameDir = join(renderDir, `frames-${proportion}`);
      await mkdir(frameDir, { recursive: true });
      for (const item of afterRun.pngs) {
        const fn = `frame_${String(item.frame).padStart(4, '0')}.png`;
        await writeFile(join(frameDir, fn), Buffer.from(item.data, 'base64'));
      }
      try {
        const mp4Path = join(renderDir, `neutral-biped-${proportion}-25fps.mp4`);
        execFileSync(
          'ffmpeg',
          [
            '-y',
            '-framerate',
            String(FPS),
            '-i',
            join(frameDir, 'frame_%04d.png'),
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-crf',
            '20',
            mp4Path,
          ],
          { stdio: 'pipe' },
        );
        artifacts.push(mp4Path);
      } catch {
        // Optional when ffmpeg is unavailable
      }

      webglParity[proportion] = {
        maxNodeVsWebglJointDeltaMm: Number(maxNodeVsWebglMm.toFixed(6)),
        maxWebglSeqVsShuffledDeltaMm: Number(maxWebglSeqVsShufMm.toFixed(6)),
      };
    }

    // Side-by-side compact vs tall at contact frame 40 (same camera)
    const compactF40 = (await readFile(join(renderDir, 'frames-compact/frame_0040.png'))).toString('base64');
    const tallF40 = (await readFile(join(renderDir, 'frames-tall/frame_0040.png'))).toString('base64');
    const propCompareB64 = await page.evaluate(
      ([l, r, ll, rl]) => window.__stitchPair(l, r, ll, rl, 640, 360),
      [
        compactF40,
        tallF40,
        'Compact Biped (1.12m) · Contact f40 (t=1.60s)',
        'Tall Biped (1.72m) · Contact f40 (t=1.60s)',
      ],
    );
    const propCmpPath = join(renderDir, 'proportions-same-camera-f40.png');
    await writeFile(propCmpPath, Buffer.from(propCompareB64, 'base64'));
    artifacts.push(propCmpPath);
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }

  report.webglParity = webglParity;
  report.visualArtifacts = artifacts;
  const reportPath = join(renderDir, 'motion-quality-report.json');
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
}

console.log(JSON.stringify(report, null, 2));
