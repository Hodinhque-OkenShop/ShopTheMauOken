// Cloudflare Worker: nhắn Telegram cho shop mỗi khi khách gửi tin trên web.
// Code này chạy trên Cloudflare (không phải GitHub Pages): dán vào Worker rồi bấm Deploy.
// Cần 2 Secret trong Settings > Variables and Secrets:
//   BOT_TOKEN: mã bot nhận từ @BotFather
//   CHAT_ID:   số ID Telegram của chủ shop (lấy từ @userinfobot)
const DB = "https://oken1-16fa2-default-rtdb.asia-southeast1.firebasedatabase.app";
const CORS = { "Access-Control-Allow-Origin": "https://hodinhque-okenshop.github.io" };

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("OK", { headers: CORS });

    const { uid, key, token } = (await request.json().catch(() => null)) || {};
    const valid = typeof uid === "string" && /^[A-Za-z0-9]{1,128}$/.test(uid) &&
      typeof key === "string" && /^[-\w]{20}$/.test(key) &&
      typeof token === "string" && token.length < 4096;
    if (!valid) return new Response("bad request", { status: 400, headers: CORS });

    // Đọc lại tin bằng phiên của chính khách: chỉ báo tin có thật trong Firebase, người ngoài không giả được.
    // shortcut: khách gọi lặp lại được cho tin của chính mình (spam thông báo); nếu bị lạm dụng thì chặn tin cũ theo thời gian trong key.
    const res = await fetch(`${DB}/chats/${uid}/messages/${key}.json?auth=${encodeURIComponent(token)}`);
    const msg = res.ok ? await res.json() : null;
    if (!msg || msg.sender !== "customer") return new Response("forbidden", { status: 403, headers: CORS });

    const text = [`💬 ${msg.email || "Khách"}`, msg.text, msg.media && msg.media.url].filter(Boolean).join("\n");
    const tg = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.CHAT_ID, text })
    });
    return new Response(tg.ok ? "ok" : await tg.text(), { status: tg.ok ? 200 : 502, headers: CORS });
  }
};
