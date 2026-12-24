/**
 * Lovart-style "Touch Edit" visual coordinate pin overlay for media & visual plugin cards.
 * Click anywhere on an asset while Touch Edit mode is active to drop numbered markers (1, 2, 3)
 * and dispatch localized visual instructions to the Agent with exact normalized (xPct, yPct) coordinates.
 */
import React, { useState } from 'react';
import type { PiCanvasTouchPin } from '../../contract/types.ts';
import { IconSend, IconTrash } from '../icons.tsx';

export interface TouchPinsOverlayProps {
  nodeId: string;
  pins: PiCanvasTouchPin[];
  active: boolean;
  locale: 'zh' | 'en';
  onAddPin: (xPct: number, yPct: number) => string;
  onUpdatePinNote: (pinId: string, note: string) => void;
  onDeletePin: (pinId: string) => void;
  onSendPinToAgent: (pin: PiCanvasTouchPin) => void;
}

export const TouchPinsOverlay: React.FC<TouchPinsOverlayProps> = ({
  pins,
  active,
  locale,
  onAddPin,
  onUpdatePinNote,
  onDeletePin,
  onSendPinToAgent,
}) => {
  const zh = locale === 'zh';
  const [openPinId, setOpenPinId] = useState<string | null>(null);

  if (!active && pins.length === 0) return null;

  return (
    <div
      className={`pc-touch-layer ${active ? 'is-armed nodrag nopan' : ''}`}
      onClick={(e) => {
        if (!active) return;
        e.stopPropagation();
        const rect = e.currentTarget.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const xPct = Math.min(96, Math.max(4, Math.round(((e.clientX - rect.left) / rect.width) * 1000) / 10));
        const yPct = Math.min(96, Math.max(4, Math.round(((e.clientY - rect.top) / rect.height) * 1000) / 10));
        const newId = onAddPin(xPct, yPct);
        setOpenPinId(newId);
      }}
    >
      {active && pins.length === 0 && (
        <div className="pc-touch-hint">
          {zh ? '点击画面任意位置打标修改' : 'Click anywhere to mark'}
        </div>
      )}

      {pins.map((pin, idx) => {
        const isOpen = openPinId === pin.id;
        return (
          <div
            key={pin.id}
            className="pc-touch-pin-wrap nodrag nopan"
            style={{ left: `${pin.xPct}%`, top: `${pin.yPct}%` }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={`pc-touch-pin ${isOpen ? 'is-open' : ''}`}
              title={pin.note || (zh ? `标注点 #${idx + 1}` : `Pin #${idx + 1}`)}
              onClick={() => setOpenPinId((prev) => (prev === pin.id ? null : pin.id))}
            >
              {idx + 1}
            </button>

            {isOpen && (
              <div className={`pc-touch-popover ${pin.xPct > 62 ? 'is-left' : ''}`}>
                <div className="pc-touch-pop-head">
                  <span className="pc-touch-pop-coord">
                    #{idx + 1} · {Math.round(pin.xPct)}%, {Math.round(pin.yPct)}%
                  </span>
                  <button
                    type="button"
                    className="pc-touch-pop-del"
                    title={zh ? '删除标注' : 'Remove pin'}
                    onClick={() => {
                      setOpenPinId(null);
                      onDeletePin(pin.id);
                    }}
                  >
                    <IconTrash size={12} />
                  </button>
                </div>
                <div className="pc-touch-pop-row">
                  <input
                    type="text"
                    className="pc-touch-pop-input"
                    autoFocus
                    value={pin.note}
                    placeholder={zh ? '把这里改成… (Enter 发送)' : 'Change this area to… (Enter)'}
                    onChange={(e) => onUpdatePinNote(pin.id, e.target.value)}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter' && pin.note.trim()) {
                        onSendPinToAgent(pin);
                        setOpenPinId(null);
                      }
                      if (e.key === 'Escape') setOpenPinId(null);
                    }}
                  />
                  <button
                    type="button"
                    className="pc-touch-pop-send"
                    disabled={!pin.note.trim()}
                    title={zh ? '发给 Agent 局部修改' : 'Send localized edit to Agent'}
                    onClick={() => {
                      if (!pin.note.trim()) return;
                      onSendPinToAgent(pin);
                      setOpenPinId(null);
                    }}
                  >
                    <IconSend size={12} />
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
