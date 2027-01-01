import {
  installHostedFrameErrorReporting,
  type HostedFrameHandshake,
  type HostedSessionActivityEvent,
  type HostedViewMount,
} from "@chengzhiyi/pi-web-protocol";

export interface CompanionHostBridge {
  readonly isHosted: boolean;
  mount: HostedViewMount | null;
  connected: boolean;
  onMountChange?: (mount: HostedViewMount) => void;
  onSessionActivity?: (event: HostedSessionActivityEvent) => void;
  onDesktopOverlayPower?: (state: { onBattery?: boolean; sleeping?: boolean }) => void;
  onDesktopOverlayWake?: () => void;
  onDesktopOverlayCursor?: (pos: { dx: number; dy: number }) => void;
  hostCall<T = unknown>(method: string, input?: unknown): Promise<T>;
  invokeAction<T = unknown>(action: string, input?: unknown): Promise<T>;
  sendMessage(text: string): Promise<void>;
  notify(message: string, level?: "info" | "error"): void;
  resize(width: number, height: number): void;
  desktopOverlayStatus(): Promise<{ supported: boolean; visible: boolean; webOverlay?: boolean; initialized?: boolean }>;
  desktopOverlayShow(options?: { width?: number; height?: number }): Promise<unknown>;
  desktopOverlayHide(): Promise<unknown>;
  desktopOverlayIgnoreMouse(ignore: boolean): void;
  desktopOverlayMoveBy(dx: number, dy: number): Promise<unknown>;
  desktopOverlaySetBounds(bounds: { x?: number; y?: number; width?: number; height?: number }): void;
  desktopOverlayFocusMain(): void;
}

const params = new URL(window.location.href).searchParams;
const parentOrigin = params.get("parentOrigin");
const pluginId = params.get("pluginId") ?? "@chengzhiyi/pi-companion";
const mountId = params.get("mountId") ?? "";
const generation = Number(params.get("generation") ?? "0");

let port: MessagePort | null = null;
let seq = 0;
let stopErrorReporting: (() => void) | null = null;
const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

export const hostBridge: CompanionHostBridge = {
  isHosted: Boolean(parentOrigin),
  mount: null,
  connected: false,
  hostCall<T = unknown>(method: string, input?: unknown): Promise<T> {
    if (!port) return Promise.reject(new Error("Host MessagePort unavailable"));
    return new Promise<T>((resolve, reject) => {
      const id = `cmp-${++seq}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Host RPC ${method} timed out`));
      }, 35_000);
      pending.set(id, { resolve: (v) => resolve(v as T), reject, timer });
      try {
        port!.postMessage({ type: "request", id, method, input });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  },
  invokeAction<T = unknown>(action: string, input?: unknown): Promise<T> {
    return this.hostCall<T>("action", { action, input });
  },
  async sendMessage(text: string): Promise<void> {
    await this.hostCall("sendMessage", { text });
  },
  notify(message: string, level: "info" | "error" = "info"): void {
    void this.hostCall("notify", { message, level }).catch(() => {});
  },
  resize(width: number, height: number): void {
    void this.hostCall("resize", { width, height }).catch(() => {});
  },
  desktopOverlayStatus(): Promise<{ supported: boolean; visible: boolean; webOverlay?: boolean; initialized?: boolean }> {
    return this.hostCall<{ supported: boolean; visible: boolean; webOverlay?: boolean; initialized?: boolean }>("desktopOverlayStatus", {})
      .catch(() => ({ supported: false, visible: false }));
  },
  desktopOverlayShow(options?: { width?: number; height?: number }): Promise<unknown> {
    return this.hostCall("desktopOverlayShow", options ?? {}).catch(() => ({ ok: false }));
  },
  desktopOverlayHide(): Promise<unknown> {
    return this.hostCall("desktopOverlayHide", {}).catch(() => ({ ok: false }));
  },
  desktopOverlayIgnoreMouse(ignore: boolean): void {
    void this.hostCall("desktopOverlayIgnoreMouse", { ignore }).catch(() => {});
  },
  desktopOverlayMoveBy(dx: number, dy: number): Promise<unknown> {
    return this.hostCall("desktopOverlayMoveBy", { dx, dy }).catch(() => null);
  },
  desktopOverlaySetBounds(bounds: { x?: number; y?: number; width?: number; height?: number }): void {
    void this.hostCall("desktopOverlaySetBounds", bounds).catch(() => {});
  },
  desktopOverlayFocusMain(): void {
    void this.hostCall("desktopOverlayFocusMain", {}).catch(() => {});
  },
};

function respondPort(id: string, ok: boolean, value?: unknown, error?: string): void {
  port?.postMessage({ type: "response", id, ok, ...(ok ? { value } : { error: { code: "error", message: error ?? "Failed" } }) });
}

function attachPort(nextPort: MessagePort, initialMount?: HostedViewMount): void {
  port = nextPort;
  hostBridge.connected = true;
  stopErrorReporting?.();
  stopErrorReporting = installHostedFrameErrorReporting((report) => hostBridge.hostCall("reportError", report));
  port.onmessage = (ev: MessageEvent) => {
    const msg = ev.data as { type?: string; id?: string; method?: string; input?: unknown; ok?: boolean; value?: unknown; error?: { message?: string } };
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "response" && typeof msg.id === "string") {
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.ok) waiter.resolve(msg.value);
      else waiter.reject(new Error(msg.error?.message ?? "Host request failed"));
      return;
    }
    if (msg.type === "request" && typeof msg.id === "string") {
      if (msg.method === "initialize" && msg.input && typeof msg.input === "object") {
        hostBridge.mount = msg.input as HostedViewMount;
        hostBridge.connected = true;
        hostBridge.onMountChange?.(hostBridge.mount);
        respondPort(msg.id, true, null);
        void hostBridge.hostCall("changed", { dirty: false, busy: false }).catch(() => {});
        return;
      }
      if (msg.method === "update" && msg.input && typeof msg.input === "object") {
        hostBridge.mount = { ...(hostBridge.mount ?? {}), ...(msg.input as HostedViewMount) };
        hostBridge.onMountChange?.(hostBridge.mount);
        respondPort(msg.id, true, null);
        return;
      }
      if (msg.method === "sessionActivity" && msg.input && typeof msg.input === "object") {
        hostBridge.onSessionActivity?.(msg.input as HostedSessionActivityEvent);
        respondPort(msg.id, true, null);
        return;
      }
      if (msg.method === "desktopOverlayPower" && msg.input && typeof msg.input === "object") {
        hostBridge.onDesktopOverlayPower?.(msg.input as { onBattery?: boolean; sleeping?: boolean });
        respondPort(msg.id, true, null);
        return;
      }
      if (msg.method === "desktopOverlayWake") {
        hostBridge.onDesktopOverlayWake?.();
        respondPort(msg.id, true, null);
        return;
      }
      if (msg.method === "desktopOverlayCursor" && msg.input && typeof msg.input === "object") {
        const pos = msg.input as { dx?: unknown; dy?: unknown };
        if (typeof pos.dx === "number" && typeof pos.dy === "number") {
          hostBridge.onDesktopOverlayCursor?.({ dx: pos.dx, dy: pos.dy });
        }
        respondPort(msg.id, true, null);
        return;
      }
      if (msg.method === "flush" || msg.method === "freeze" || msg.method === "resume" || msg.method === "dispose") {
        if (msg.method === "dispose") {
          stopErrorReporting?.();
          stopErrorReporting = null;
        }
        respondPort(msg.id, true, null);
        return;
      }
      respondPort(msg.id, true, null);
    }
  };
  port.start();
  if (initialMount) {
    hostBridge.mount = initialMount;
    hostBridge.onMountChange?.(initialMount);
  }
}

if (parentOrigin) {
  window.addEventListener("message", (ev: MessageEvent) => {
    if (ev.origin !== parentOrigin) return;
    const data = ev.data as Partial<HostedFrameHandshake> & { mount?: HostedViewMount };
    if (data?.type !== "pi:hosted:connect" || data.protocol !== 1 || data.pluginId !== pluginId || data.mountId !== mountId || data.generation !== generation) return;
    const transferred = ev.ports[0];
    if (!transferred) return;
    attachPort(transferred, data.mount);
  });
}
