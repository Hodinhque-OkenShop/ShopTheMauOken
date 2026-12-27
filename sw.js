// Chạy ngầm trên máy khách: hiện thông báo "Shop đã trả lời" và mở khung chat khi khách bấm vào.
// Không có xử lý fetch nên không cache gì, trang web vẫn tải như bình thường.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) {}
  // Trình duyệt bắt buộc mỗi lần nhận phải hiện thông báo, nên luôn hiện (kể cả khi thiếu nội dung).
  e.waitUntil(self.registration.showNotification(d.title || "💬 Shop", {
    body: d.body || "",
    icon: "assets/icon-192.png",
    data: { url: new URL("./?chat=1", self.registration.scope).href }
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const page = pages.find(c => c.url.startsWith(self.registration.scope) && !/[?&]admin\b/.test(c.url));
    if (page) {
      await page.focus();
      page.postMessage({ type: "open-chat" });
      return;
    }
    await self.clients.openWindow(e.notification.data?.url || self.registration.scope);
  })());
});
