export interface OverlayPointerStart {
  pointerId: number;
  pointerType: string;
  button: number;
  isPrimary: boolean;
  clientX: number;
  clientY: number;
  screenX: number;
  screenY: number;
}

export interface OverlayPointerMove {
  pointerId: number;
  clientX: number;
  clientY: number;
  screenX: number;
  screenY: number;
}

export interface OverlayDragEndResult {
  handled: boolean;
  moved: boolean;
  cancelled: boolean;
  pointerType: string;
}

interface ActiveDragSession {
  pointerId: number;
  pointerType: string;
  mode: "screen" | "client";
  threshold: number;
  downScreenX: number;
  downScreenY: number;
  lastScreenX: number;
  lastScreenY: number;
  anchorClientX: number;
  anchorClientY: number;
  moved: boolean;
  inFlight: boolean;
}

export interface OverlayDragController {
  isActive(pointerId?: number): boolean;
  start(event: OverlayPointerStart): boolean;
  move(event: OverlayPointerMove): { handled: boolean; moved: boolean };
  end(pointerId: number, cancelled?: boolean): OverlayDragEndResult;
}

/**
 * Coordinates pointer dragging for both native desktop overlay windows and web iframes.
 *
 * - Native desktop overlays and desktop mice use incremental screen coordinates so fast
 *   drags stay synchronous with zero frame lag.
 * - Touch/pen gestures inside web iframes use iframe-local client deltas serialized across
 *   each host move + paint frame, avoiding mobile Safari screenX iframe coordinate bugs.
 */
export function createOverlayDragController(options: {
  isDesktopWindow: () => boolean;
  moveBy: (dx: number, dy: number) => unknown | Promise<unknown>;
  scheduleAfterMove?: (cb: () => void) => void;
  onDragStart?: () => void;
  onDragVelocity?: (dx: number, dy: number) => void;
  onDragEnd?: () => void;
}): OverlayDragController {
  const scheduleAfterMove = options.scheduleAfterMove ?? ((cb: () => void) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      cb();
    };
    const timer = setTimeout(finish, 48);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        clearTimeout(timer);
        finish();
      });
    }
  });

  let active: ActiveDragSession | null = null;

  return {
    isActive(pointerId?: number): boolean {
      if (!active) return false;
      return pointerId === undefined || active.pointerId === pointerId;
    },

    start(event: OverlayPointerStart): boolean {
      if (!event.isPrimary) return false;
      if (event.pointerType === "mouse" && event.button !== 0) return false;
      if (active) return false;

      const useScreen = options.isDesktopWindow() || event.pointerType === "mouse";
      active = {
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        mode: useScreen ? "screen" : "client",
        threshold: event.pointerType === "touch" ? 8 : 5,
        downScreenX: event.screenX,
        downScreenY: event.screenY,
        lastScreenX: event.screenX,
        lastScreenY: event.screenY,
        anchorClientX: event.clientX,
        anchorClientY: event.clientY,
        moved: false,
        inFlight: false,
      };
      return true;
    },

    move(event: OverlayPointerMove): { handled: boolean; moved: boolean } {
      const session = active;
      if (!session || session.pointerId !== event.pointerId) {
        return { handled: false, moved: false };
      }

      if (session.mode === "screen") {
        if (!session.moved && Math.hypot(event.screenX - session.downScreenX, event.screenY - session.downScreenY) >= session.threshold) {
          session.moved = true;
          options.onDragStart?.();
        }
        if (session.moved) {
          const dx = event.screenX - session.lastScreenX;
          const dy = event.screenY - session.lastScreenY;
          if (dx !== 0 || dy !== 0) {
            session.lastScreenX = event.screenX;
            session.lastScreenY = event.screenY;
            void options.moveBy(dx, dy);
            options.onDragVelocity?.(dx, dy);
          }
        }
        return { handled: true, moved: session.moved };
      }

      if (session.inFlight) {
        return { handled: true, moved: session.moved };
      }

      const dx = Math.round(event.clientX - session.anchorClientX);
      const dy = Math.round(event.clientY - session.anchorClientY);
      if (!session.moved && Math.hypot(dx, dy) < session.threshold) {
        return { handled: true, moved: false };
      }
      if (!session.moved) {
        session.moved = true;
        options.onDragStart?.();
      }
      if (dx !== 0 || dy !== 0) {
        session.inFlight = true;
        options.onDragVelocity?.(dx, dy);
        void Promise.resolve(options.moveBy(dx, dy))
          .catch(() => {})
          .finally(() => {
            scheduleAfterMove(() => {
              if (active === session) {
                session.inFlight = false;
              }
            });
          });
      }
      return { handled: true, moved: session.moved };
    },

    end(pointerId: number, cancelled = false): OverlayDragEndResult {
      const session = active;
      if (!session || session.pointerId !== pointerId) {
        return { handled: false, moved: false, cancelled, pointerType: "" };
      }
      active = null;
      if (session.moved) {
        options.onDragEnd?.();
      }
      return {
        handled: true,
        moved: session.moved,
        cancelled,
        pointerType: session.pointerType,
      };
    },
  };
}
