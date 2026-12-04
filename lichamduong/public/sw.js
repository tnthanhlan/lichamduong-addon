const CACHE = "lich-am-duong-v11";
const FILES = ["./index.html", "./lunar.js", "./app.js", "./manifest.json", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(FILES)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
  );
  self.clients.claim();
});

// Network-first: luôn thử lấy bản mới nhất từ mạng trước.
// Chỉ dùng bản đã lưu (cache) khi không có mạng hoặc mạng lỗi.
// Tránh bị kẹt vĩnh viễn ở một bản cache hỏng như trước.
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  if (e.request.url.includes("/api/")) return; // luôn lấy dữ liệu trực tiếp từ server, không cache
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const resClone = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, resClone)).catch(() => {});
        return res;
      })
      .catch(() => caches.match(e.request).then(res => res || caches.match("./index.html")))
  );
});

// ---- Thông báo đẩy từ máy chủ (hoạt động cả khi ứng dụng/trình duyệt đã đóng) ----
async function pingClients() {
  const cs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  cs.forEach((c) => c.postMessage({ type: "refresh-pending" }));
}

self.addEventListener("push", (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch (err) {
    d = { title: "Nhắc nhở", body: e.data ? e.data.text() : "" };
  }
  const isReminder = d.type === "reminder";
  const opts = {
    body: d.body || "",
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    tag: d.tag || "lich-nhac",
    renotify: true,
    requireInteraction: isReminder, // nằm lại trên màn hình cho tới khi bạn xử lý
    vibrate: [250, 120, 250, 120, 250],
    data: { id: d.id, key: d.key, type: d.type },
    actions: isReminder ? [{ action: "ack", title: "Đã xác nhận" }] : [],
  };
  e.waitUntil(self.registration.showNotification(d.title || "Nhắc nhở", opts).then(pingClients));
});

self.addEventListener("notificationclick", (e) => {
  const data = e.notification.data || {};
  e.notification.close();
  if (e.action === "ack" && data.id) {
    e.waitUntil(
      fetch("/api/reminders/" + encodeURIComponent(data.id) + "/ack", { method: "POST" })
        .then((r) => {
          if (!r.ok) throw new Error("ack failed");
          return pingClients();
        })
        .catch(() => self.clients.openWindow("/")) // lỗi mạng: mở app để xác nhận thủ công
    );
    return;
  }
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((cs) => {
      for (const c of cs) {
        if ("focus" in c) { c.postMessage({ type: "refresh-pending" }); return c.focus(); }
      }
      return self.clients.openWindow("/");
    })
  );
});
