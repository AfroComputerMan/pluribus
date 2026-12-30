const shell = ["/", "/app.js", "/app.css", "/manifest.webmanifest", "/192.png", "/512.png"];
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open("pluribus").then((cache) => cache.addAll(shell)));
});
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    url.origin !== location.origin ||
    !shell.includes(url.pathname) ||
    event.request.method !== "GET"
  )
    return;
  event.respondWith(fetch(event.request).catch(() => caches.match(url.pathname)));
});
