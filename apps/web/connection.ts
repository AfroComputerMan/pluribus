import { frame, apply, type Frame } from "../../packages/protocol";
export function endpoint(address: string) {
  const url = new URL(address);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw Error();
  if (["https:", "wss:"].includes(url.protocol)) url.protocol = "wss:";
  else if (
    ["http:", "ws:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  )
    url.protocol = "ws:";
  else throw Error();
  return url.origin + "/socket";
}
export function connect(
  update: (view: Frame | undefined, status: string) => void,
) {
  let socket: WebSocket | undefined,
    retry = 0,
    timer = 0;
  let page = "",
    view: Frame | undefined;
  let address = localStorage.address || location.origin;
  let key = localStorage.credential;
  function subscribe() {
    if (socket?.readyState === 1)
      socket.send(
        JSON.stringify({
          v: 1,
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
      ws = new WebSocket(endpoint(address));
    } catch {
      return update(undefined, "Use HTTPS or a loopback address.");
    }
    socket = ws;
    ws.onopen = subscribe;
    ws.onmessage = (e) => {
      if (socket !== ws) return;
      let data;
      try {
        data = frame.parse(JSON.parse(e.data));
      } catch {
        return ws.close(4400);
      }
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
      if (e.code === 4401 || e.code === 4400) {
        localStorage.removeItem("credential");
        key = "";
        view = undefined;
        return update(
          undefined,
          e.code === 4401
            ? "Code refused or expired. Pair again."
            : "Incompatible server version.",
        );
      }
      update(view, "Disconnected · Reconnecting…");
      timer = window.setTimeout(
        open,
        Math.min(20000, 500 * 2 ** retry++) + Math.random() * 400,
      );
    };
  }
  return {
    visit(next: string) {
      if (next === page) return;
      page = next;
      view = undefined;
      update(undefined, key ? "Connecting…" : "");
      if (socket) subscribe();
      else open();
    },
    pair(url: string, code: string) {
      address = url;
      key = code;
      view = undefined;
      update(undefined, "Connecting…");
      open();
    },
  };
}
