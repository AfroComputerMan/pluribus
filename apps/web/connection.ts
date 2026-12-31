import { frame, apply, type Action, type Frame } from "../../packages/protocol";
export function endpoint(address: string) {
  const url = new URL(address);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") throw Error();
  if (["https:", "wss:"].includes(url.protocol)) url.protocol = "wss:";
  else if (
    ["http:", "ws:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  )
    url.protocol = "ws:";
  else throw Error();
  return url.origin + "/socket";
}
export const defaultAddress = () =>
  localStorage.address || process.env.SERVER_URL || location.origin;
export function connect(update: (view: Frame | undefined, status: string) => void) {
  let socket: WebSocket | undefined,
    retry = 0,
    timer = 0;
  let page = "",
    view: Frame | undefined;
  let address = defaultAddress();
  let key = localStorage.credential;
  let pairing = false;
  function subscribe(action?: Action) {
    if (socket?.readyState === 1)
      socket.send(
        JSON.stringify({
          v: 1,
          device: deviceName(),
          ...action,
          page,
          key,
          since: view && { log: view.log, seq: view.seq },
        }),
      );
  }
  function stop() {
    clearTimeout(timer);
    socket?.close();
    socket = undefined;
  }
  function open() {
    stop();
    if (!key) return update(undefined, "");
    let ws;
    try {
      const url = new URL(endpoint(address));
      const factory = new URLSearchParams(location.search).get("factory");
      if (factory) url.searchParams.set("factory", factory);
      ws = new WebSocket(url);
    } catch {
      return update(undefined, "Use HTTPS or a loopback address.");
    }
    socket = ws;
    let factories: Frame["factories"], icons: Frame["icons"];
    ws.onopen = () => subscribe();
    ws.onmessage = (e) => {
      if (socket !== ws) return;
      let data;
      try {
        const raw = JSON.parse(e.data);
        if (raw.heartbeat === true) {
          if (view) update(view, "");
          return;
        }
        data = frame.parse(raw);
      } catch {
        return ws.close(4400);
      }
      factories = data.factories ?? factories;
      icons = data.icons ?? icons;
      data.factories = factories;
      data.icons = icons;
      pairing = false;
      if (data.token) {
        key = localStorage.credential = data.token;
        localStorage.address = address;
      }
      if (data.page !== page) {
        subscribe();
        return;
      }
      retry = 0;
      view = apply(view, data);
      update(view, "");
    };
    ws.onclose = (e) => {
      if (ws !== socket) return;
      if (e.code === 4404) {
        location.replace("?global#home");
        return;
      }
      if (e.code === 4401 || e.code === 4400) {
        localStorage.removeItem("credential");
        key = "";
        view = undefined;
        return update(
          undefined,
          e.code === 4401 ? "Code refused or expired. Pair again." : "Incompatible server version.",
        );
      }
      update(view, "Disconnected · Reconnecting…");
      timer = window.setTimeout(open, Math.min(20000, 500 * 2 ** retry++) + Math.random() * 400);
    };
  }
  return {
    action: subscribe,
    retry: open,
    visit(next: string) {
      if (next === page) return;
      page = next;
      view = undefined;
      update(undefined, key ? "Connecting…" : "");
      if (socket) {
        if (!pairing) subscribe();
      } else open();
    },
    pair(url: string, code: string) {
      address = url;
      key = code;
      pairing = true;
      view = undefined;
      update(undefined, "Connecting…");
      open();
    },
  };
}

function deviceName() {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua)
    ? "Android"
    : /iPhone|iPad/.test(ua)
      ? "iOS"
      : /Windows/.test(ua)
        ? "Windows"
        : /Macintosh/.test(ua)
          ? "macOS"
          : "Linux";
  const browser = /Edg/.test(ua)
    ? "Edge"
    : /Firefox|FxiOS/.test(ua)
      ? "Firefox"
      : /Chrome|CriOS/.test(ua)
        ? "Chrome"
        : /Safari/.test(ua)
          ? "Safari"
          : "Browser";
  return browser + " on " + os;
}
