/**
 * Gate 3 Lightweight Offline Animatic Overlay Player for `@chengzhiyi/pi-canvas`.
 * Walks storyboard frames along `flow` edges (falling back to left-to-right order),
 * plays timed durations with live script captions, scrubber, and optional local audioRef playback.
 * 100% HOSTED_FRAME_CSP safe (zero external requests, zero inline scripts).
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AnimaticFrame } from '../contract/graph.ts';
import { MiniMarkdown } from './markdown.tsx';
import { SafeZoneOverlay, useWorkspaceMediaAsset } from './nodes/CanvasNodes.tsx';

interface AnimaticPlayerProps {
  frames: AnimaticFrame[];
  workspaceAssetBase?: string;
  locale: 'zh' | 'en';
  onClose: () => void;
  onSetStatus: (nodeId: string, status: 'pass' | 'revise') => void;
}

function formatSec(sec: number): string {
  const clamped = Math.max(0, sec);
  const mins = Math.floor(clamped / 60);
  const rem = clamped - mins * 60;
  return mins > 0 ? `${mins}:${rem.toFixed(1).padStart(4, '0')}` : `${rem.toFixed(1)}s`;
}

export function AnimaticPlayer({
  frames,
  workspaceAssetBase,
  locale,
  onClose,
  onSetStatus,
}: AnimaticPlayerProps) {
  const zh = locale === 'zh';
  const [playing, setPlaying] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [showSafeZone, setShowSafeZone] = useState(false);
  const audioElRef = useRef<HTMLAudioElement | null>(null);

  const timeline = useMemo(() => {
    let cursor = 0;
    const segments = frames.map((frame) => {
      const start = cursor;
      const dur = Math.max(0.5, frame.durationSec || 3);
      cursor += dur;
      return { frame, start, end: cursor, duration: dur };
    });
    return { segments, totalDuration: cursor };
  }, [frames]);

  const currentIdx = useMemo(() => {
    if (timeline.segments.length === 0) return 0;
    for (let i = 0; i < timeline.segments.length; i += 1) {
      if (elapsedSec < timeline.segments[i]!.end - 0.001) return i;
    }
    return timeline.segments.length - 1;
  }, [elapsedSec, timeline.segments]);

  const activeSegment = timeline.segments[currentIdx] ?? null;
  const activeFrame = activeSegment?.frame ?? null;

  const { asset: visualAsset, onStreamError: onVisualStreamError } = useWorkspaceMediaAsset(
    activeFrame?.file,
    activeFrame?.mediaKind ?? 'file',
    workspaceAssetBase,
  );
  const { asset: audioAsset, onStreamError: onAudioStreamError } = useWorkspaceMediaAsset(
    activeFrame?.audioRef,
    'audio',
    workspaceAssetBase,
  );

  // Timed playback ticker
  useEffect(() => {
    if (!playing || timeline.totalDuration <= 0) return;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const dt = Math.min(0.25, (now - last) / 1000);
      last = now;
      setElapsedSec((prev) => {
        const next = prev + dt;
        if (next >= timeline.totalDuration) {
          setPlaying(false);
          return timeline.totalDuration;
        }
        return next;
      });
    }, 50);
    return () => clearInterval(timer);
  }, [playing, timeline.totalDuration]);

  // Sync optional local audioRef element with Play/Pause
  useEffect(() => {
    const el = audioElRef.current;
    if (!el || !audioAsset?.url) return;
    if (playing) {
      void el.play().catch(() => undefined);
    } else {
      el.pause();
    }
  }, [playing, audioAsset?.url, activeFrame?.nodeId]);

  const jumpToFrame = (index: number) => {
    const bounded = Math.max(0, Math.min(timeline.segments.length - 1, index));
    const seg = timeline.segments[bounded];
    if (seg) setElapsedSec(seg.start);
  };

  const togglePlay = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (elapsedSec >= timeline.totalDuration - 0.05) {
      setElapsedSec(0);
    }
    setPlaying(true);
  };

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === ' ') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        jumpToFrame(currentIdx + 1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        jumpToFrame(currentIdx - 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  return (
    <div className="pc-animatic-backdrop" data-testid="animatic-overlay" onClick={onClose}>
      <div className="pc-animatic-modal" onClick={(e) => e.stopPropagation()}>
        <header className="pc-animatic-head">
          <div className="pc-animatic-head-left">
            <span className="pc-pill pc-pill-gate">Gate 3</span>
            <strong data-testid="animatic-frame-title">
              {activeFrame ? activeFrame.title : zh ? 'Animatic 预演' : 'Animatic Preview'}
            </strong>
            {frames.length > 0 && (
              <span className="pc-badge" data-testid="animatic-counter">
                {currentIdx + 1} / {frames.length}
              </span>
            )}
          </div>
          <div className="pc-animatic-head-right">
            <button
              type="button"
              className={`pc-btn pc-btn-subtle ${showSafeZone ? 'is-active-btn' : ''}`}
              data-testid="animatic-safe-zone-btn"
              onClick={() => setShowSafeZone((v) => !v)}
            >
              9:16
            </button>
            <button type="button" className="pc-btn" data-testid="animatic-close-btn" onClick={onClose}>
              ✕
            </button>
          </div>
        </header>

        <div className="pc-animatic-stage">
          {!activeFrame ? (
            <div className="pc-md-empty">
              {zh ? '当前画布暂无可预演的分镜或媒体卡片' : 'No storyboard shots or media cards to preview yet'}
            </div>
          ) : (
            <>
              <div className="pc-animatic-viewport">
                {activeFrame.file && activeFrame.mediaKind === 'image' && visualAsset?.url ? (
                  <img
                    src={visualAsset.url}
                    alt={activeFrame.title}
                    className="pc-animatic-media"
                    onError={onVisualStreamError}
                  />
                ) : activeFrame.file && activeFrame.mediaKind === 'video' && visualAsset?.url ? (
                  <video
                    key={activeFrame.nodeId}
                    src={visualAsset.url}
                    controls
                    autoPlay={playing}
                    playsInline
                    muted
                    className="pc-animatic-media"
                    onError={onVisualStreamError}
                  />
                ) : (
                  <div className="pc-animatic-text-slide">
                    <div className="pc-animatic-slide-kicker">
                      #{currentIdx + 1} · {activeFrame.durationSec}s
                    </div>
                    <h3 className="pc-animatic-slide-title">{activeFrame.title}</h3>
                    {activeFrame.text && <MiniMarkdown text={activeFrame.text} />}
                  </div>
                )}
                {showSafeZone && <SafeZoneOverlay nodeId={`animatic-${activeFrame.nodeId}`} />}
              </div>

              <div className="pc-animatic-caption" data-testid="animatic-caption">
                {activeFrame.caption}
              </div>

              {activeFrame.audioRef && audioAsset?.url && (
                <audio
                  ref={audioElRef}
                  key={activeFrame.audioRef}
                  src={audioAsset.url}
                  controls
                  className="pc-animatic-audio"
                  onError={onAudioStreamError}
                />
              )}
            </>
          )}
        </div>

        <footer className="pc-animatic-footer">
          <div className="pc-animatic-scrubber-row">
            <span className="pc-badge">{formatSec(elapsedSec)}</span>
            <input
              type="range"
              className="pc-animatic-scrubber"
              data-testid="animatic-scrubber"
              min={0}
              max={Math.max(0.5, timeline.totalDuration)}
              step={0.1}
              value={Math.min(elapsedSec, Math.max(0.5, timeline.totalDuration))}
              onChange={(e) => {
                setPlaying(false);
                setElapsedSec(Number(e.target.value));
              }}
            />
            <span className="pc-badge">{formatSec(timeline.totalDuration)}</span>
          </div>

          <div className="pc-animatic-controls">
            <div className="pc-animatic-transport">
              <button
                type="button"
                className="pc-btn pc-btn-subtle"
                data-testid="animatic-prev-btn"
                disabled={currentIdx <= 0}
                onClick={() => jumpToFrame(currentIdx - 1)}
              >
                ⏮ {zh ? '上一镜' : 'Prev'}
              </button>
              <button
                type="button"
                className="pc-btn pc-btn-primary"
                data-testid="animatic-play-btn"
                disabled={frames.length === 0}
                onClick={togglePlay}
              >
                {playing ? (zh ? '⏸ 暂停' : '⏸ Pause') : (zh ? '▶ 播放' : '▶ Play')}
              </button>
              <button
                type="button"
                className="pc-btn pc-btn-subtle"
                data-testid="animatic-next-btn"
                disabled={currentIdx >= frames.length - 1}
                onClick={() => jumpToFrame(currentIdx + 1)}
              >
                {zh ? '下一镜' : 'Next'} ⏭
              </button>
            </div>

            {activeFrame && (
              <div className="pc-animatic-review">
                <button
                  type="button"
                  className={`pc-gate-pill ${activeFrame.status === 'pass' ? 'is-pass' : ''}`}
                  onClick={() => onSetStatus(activeFrame.nodeId, 'pass')}
                >
                  ✓ {zh ? '通过' : 'Pass'}
                </button>
                <button
                  type="button"
                  className={`pc-gate-pill ${activeFrame.status === 'revise' ? 'is-revise' : ''}`}
                  onClick={() => onSetStatus(activeFrame.nodeId, 'revise')}
                >
                  ✎ {zh ? '需修改' : 'Revise'}
                </button>
              </div>
            )}
          </div>

          {frames.length > 0 && (
            <div className="pc-animatic-steps">
              {timeline.segments.map((seg, i) => (
                <button
                  key={seg.frame.nodeId}
                  type="button"
                  className={`pc-animatic-step ${i === currentIdx ? 'is-current' : ''} ${seg.frame.status === 'pass' ? 'is-pass' : seg.frame.status === 'revise' ? 'is-revise' : ''}`}
                  data-testid={`animatic-step-${i}`}
                  onClick={() => jumpToFrame(i)}
                >
                  <span>{i + 1}. {seg.frame.title}</span>
                  <span className="pc-animatic-step-dur">{seg.duration}s</span>
                </button>
              ))}
            </div>
          )}
        </footer>
      </div>
    </div>
  );
}
