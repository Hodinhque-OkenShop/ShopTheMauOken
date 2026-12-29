// Cloudflare Worker của shop: nối chat trên web với Telegram.
// - Khách nhắn trên web: bot báo vào chủ đề (topic) riêng của khách đó trong chat của bot với chủ shop.
// - Chủ shop nhắn trong chủ đề đó: tin hiện trên web như shop trả lời.
// Code này chạy trên Cloudflare (không phải GitHub Pages). Cần trên Cloudflare:
//   BOT_TOKEN (Secret):       mã bot nhận từ @BotFather
//   CHAT_ID:                  số ID Telegram của chủ shop (lấy từ @userinfobot)
//   BOT_FB_PASSWORD (Secret): mật khẩu tài khoản Firebase riêng của bot (BOT_EMAIL bên dưới)
//   VAPID_PRIVATE (Secret):   khóa bí mật (JWK) để gửi thông báo về máy khách; khóa công khai nằm trong index.html
//   BINANCE_KEY, BINANCE_SECRET (Secret): khóa API Binance CHỈ ĐỌC, để xem tiền khách chuyển (bán tự động)
//   Cron "* * * * *" (wrangler.jsonc: triggers.crons): bán tự động chạy mỗi phút
// Deploy xong mở /setup một lần để bật chế độ chủ đề và nối webhook Telegram.
const DB = "https://oken1-16fa2-default-rtdb.asia-southeast1.firebasedatabase.app";
const API_KEY = "AIzaSyBMxaDcWQFRuFXJaYIa1ydyyb0vSBHglt4";
const BOT_EMAIL = "tg-bot@okenshop.invalid";
const CORS = { "Access-Control-Allow-Origin": "https://hodinhque-okenshop.github.io" };
const OK = () => new Response("ok");

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/tg") {
      // Telegram gửi lại update nếu không nhận được 200, nên lỗi gì cũng trả 200 (lỗi đã báo cho chủ shop).
      try { return await onTelegram(request, env); } catch (_) { return OK(); }
    }
    if (url.pathname === "/tick") {
      // Việc mỗi phút chạy ở đây: cron chạy ở máy Cloudflare bất kỳ (có lúc ở nước Binance chặn, lỗi 451), còn fetch thì
      // chạy ở vùng đặt sẵn (placement Tokyo trong wrangler.jsonc). Chỉ chính Worker gọi được, qua service binding SELF.
      if (request.method !== "POST" || request.headers.get("x-tick") !== await hookSecret(env, "tick")) return new Response("forbidden", { status: 403 });
      await runTick(env);
      return OK();
    }
    if (url.pathname === "/setup") return Response.json(await setup(url, env));
    if (url.pathname === "/stock") return await onStock(env).catch(() => jres({ err: "stock" }, 503));
    if (request.method !== "POST") return new Response("OK", { headers: CORS });
    try {
      if (url.pathname === "/push") return await onAdminReply(request, env);
      if (url.pathname === "/x") return await onTransfer(request, env);
      if (url.pathname === "/order") return await onOrder(request, env);
      if (url.pathname === "/order/check") return await onOrderCheck(request, env);
      if (url.pathname === "/order/cancel") return await onOrderCancel(request, env);
      if (url.pathname === "/order/go") return await onOrderGo(request, env);
      return await onCustomerMessage(request, env);
    } catch (e) {
      return new Response("error: " + e.message, { status: 500, headers: CORS });
    }
  },
  // Mỗi phút (cron "* * * * *"): khớp tiền Binance, chia đơn cho các máy, theo dõi tiến độ, nhắn khách.
  async scheduled(event, env, ctx) {
    if (!env.SELF) return ctx.waitUntil(runTick(env));
    // Không chạy lại tại chỗ khi gọi lỗi: tại chỗ có thể đúng nước bị Binance chặn, và lỡ bên kia đã chạy thì thành chạy 2 lần.
    ctx.waitUntil(hookSecret(env, "tick")
      .then(k => env.SELF.fetch("https://hayday-notify/tick", { method: "POST", headers: { "x-tick": k } }))
      .then(r => { if (!r.ok) throw new Error(`gọi /tick lỗi ${r.status}`); })
      .catch(e => tickError(env, e)));
  }
};

const tickError = (env, e) => fb(env, "PATCH", "salestat", { tick: String(e.message).slice(0, 300), tickAt: Date.now() }).catch(() => {});
const runTick = env => saleTick(env).catch(e => tickError(env, e));

// Đọc lại tin bằng phiên của người gửi (khách hoặc admin): chỉ xử lý tin có thật trong Firebase, người ngoài không giả được.
async function readMessage(request) {
  const { uid, key, token } = (await request.json().catch(() => null)) || {};
  const valid = typeof uid === "string" && /^[A-Za-z0-9]{1,128}$/.test(uid) &&
    typeof key === "string" && /^[-\w]{20}$/.test(key) &&
    typeof token === "string" && token.length < 4096;
  if (!valid) return { bad: new Response("bad request", { status: 400, headers: CORS }) };
  const res = await fetch(`${DB}/chats/${uid}/messages/${key}.json?auth=${encodeURIComponent(token)}`);
  return { uid, msg: res.ok ? await res.json() : null };
}

// ---------- Khách nhắn trên web -> chủ đề của khách trên Telegram ----------
async function onCustomerMessage(request, env) {
  const { bad, uid, msg } = await readMessage(request);
  if (bad) return bad;
  // shortcut: khách gọi lặp lại được cho tin của chính mình (spam thông báo); nếu bị lạm dụng thì chặn tin cũ theo thời gian trong key.
  if (!msg || msg.sender !== "customer") return new Response("forbidden", { status: 403, headers: CORS });

  const text = [`💬 ${msg.email || "Khách"}`, msg.text, msg.media && msg.media.url].filter(Boolean).join("\n");
  const r = await sendToTopic(env, uid, msg.email, text);
  return new Response(r.ok ? "ok" : r.description || "telegram error", { status: r.ok ? 200 : 502, headers: CORS });
}

async function sendToTopic(env, uid, email, text) {
  const send = (thread) => tg(env, "sendMessage", { chat_id: env.CHAT_ID, text, ...(thread ? { message_thread_id: thread } : {}) });
  // Chưa dùng được chủ đề (luật Firebase chưa có, chủ đề chưa bật...): báo vào chat chính như trước.
  let thread = await topicFor(env, uid, email, false).catch(() => null);
  let r = await send(thread);
  if (!r.ok && thread) {
    // Chủ shop đã xóa chủ đề: mở chủ đề mới. Lỗi khác: báo vào chat chính để không mất tin.
    const gone = /thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(r.description || "");
    thread = gone ? await topicFor(env, uid, email, true).catch(() => null) : null;
    r = await send(thread);
  }
  return r;
}

// Khách gửi 2 tin liền nhau thì chỉ tạo 1 chủ đề.
// shortcut: chỉ chặn trùng trong cùng một isolate; nếu hay thấy 2 chủ đề cho 1 khách thì chuyển sang Durable Object.
const creating = new Map();
async function topicFor(env, uid, email, forceNew) {
  if (!forceNew) {
    const known = await fb(env, "GET", `tg/u/${uid}`);
    if (typeof known === "number") return known;
  }
  if (!creating.has(uid)) {
    creating.set(uid, (async () => {
      const r = await tg(env, "createForumTopic", { chat_id: env.CHAT_ID, name: (email || "Khách").slice(0, 128) });
      if (!r.ok) throw new Error("createForumTopic: " + r.description);
      const thread = r.result.message_thread_id;
      await fb(env, "PUT", `tg/t/${thread}`, uid);
      await fb(env, "PUT", `tg/u/${uid}`, thread);
      return thread;
    })().finally(() => creating.delete(uid)));
  }
  return creating.get(uid);
}

// ---------- Chủ shop nhắn trong chủ đề -> tin của shop trên web ----------
async function onTelegram(request, env) {
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== await hookSecret(env)) {
    return new Response("forbidden", { status: 403 });
  }
  const m = (await request.json().catch(() => null))?.message;
  // Chỉ nhận tin chủ shop tự gõ trong chat riêng với bot; người lạ nhắn bot thì bỏ qua.
  if (!m || String(m.chat?.id) !== String(env.CHAT_ID) || String(m.from?.id) !== String(env.CHAT_ID)) return OK();

  const text = (m.text || "").trim();
  const hasMedia = ["photo", "video", "document", "sticker", "voice", "audio", "animation", "video_note"].some(k => m[k]);
  if (!text && !hasMedia) return OK(); // tin hệ thống (tạo/đổi tên chủ đề, ghim...): bỏ qua

  const thread = m.is_topic_message ? m.message_thread_id : null;
  const reply = (text) => tg(env, "sendMessage", { chat_id: env.CHAT_ID, text, ...(thread ? { message_thread_id: thread } : {}) });
  if (!thread) {
    await reply("Muốn trả lời khách nào, bạn mở chủ đề mang email của khách đó rồi nhắn trong đó.");
    return OK();
  }
  if (!text) {
    await reply("Hiện chỉ gửi được chữ lên web, chưa gửi được ảnh, video hay sticker.");
    return OK();
  }
  if (text.length > 2000) {
    await reply("Tin dài quá 2000 ký tự, bạn chia nhỏ rồi gửi lại nhé.");
    return OK();
  }
  const now = Date.now();
  let uid;
  try {
    uid = await fb(env, "GET", `tg/t/${thread}`);
    if (typeof uid !== "string") {
      await reply("Chủ đề này không gắn với khách nào trên web, nên tin chưa được gửi.");
      return OK();
    }
    await fb(env, "POST", `chats/${uid}/messages`, { sender: "admin", text, ts: now });
  } catch (e) {
    await reply(`❌ Chưa gửi được lên web (${e.message}). Bạn gửi lại, hoặc trả lời trong trang admin.`);
    return OK();
  }
  // Tin đã lên web; mấy bước sau hỏng thì thôi, không báo lỗi để tránh bạn gửi trùng.
  await fb(env, "PATCH", `chats/${uid}/meta`, { lastMessage: "Shop: " + text, adminReadTs: now, updatedAt: now }).catch(() => {});
  const r = await tg(env, "setMessageReaction", { chat_id: env.CHAT_ID, message_id: m.message_id, reaction: [{ type: "emoji", emoji: "👍" }] });
  if (!r.ok) await reply("✅ Đã gửi lên web");
  await sendPush(env, uid, text).catch(() => {});
  return OK();
}

// ---------- Shop trả lời trên trang admin -> thông báo về máy khách ----------
async function onAdminReply(request, env) {
  const { bad, uid, msg } = await readMessage(request);
  if (bad) return bad;
  // Chỉ tin của shop, gửi trong 10 phút gần đây (đồng hồ máy admin có thể lệch vài phút).
  // Khách tự gọi được cho tin shop gửi chính mình, nhưng chỉ làm máy của chính khách đó kêu.
  if (!msg || msg.sender !== "admin" || !(Math.abs(Date.now() - msg.ts) < 10 * 60000)) {
    return new Response("forbidden", { status: 403, headers: CORS });
  }
  return new Response(String(await sendPush(env, uid, msg.text)), { headers: CORS });
}

// ---------- Mã chuyển chat (dùng 1 lần) -> trả lại phiên chat cho chỗ mới mở ----------
async function onTransfer(request, env) {
  const { x } = (await request.json().catch(() => null)) || {};
  const m = /^([A-Za-z0-9]{1,128})\.([A-Za-z0-9]{24})$/.exec(typeof x === "string" ? x : "");
  if (!m) return new Response("bad request", { status: 400, headers: CORS });
  const rec = await fb(env, "GET", `xfer/${m[1]}`);
  if (!rec || rec.code !== m[2] || !(rec.exp > Date.now())) return new Response("not found", { status: 404, headers: CORS });
  await fb(env, "DELETE", `xfer/${m[1]}`);
  return Response.json({ uid: m[1], rt: rec.rt, email: rec.email || "" }, { headers: CORS });
}

// ---------- Gửi thông báo đẩy (Web Push: mã hóa RFC 8291, ký VAPID RFC 8292) ----------
const SITE = "https://hodinhque-okenshop.github.io/ShopTheMauOken/";
// Chỉ gửi tới máy chủ thông báo thật của Google, Mozilla, Apple, Microsoft.
const PUSH_HOSTS = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/;
const PUSH_TITLES = {
  vi: "💬 Shop đã trả lời",
  en: "💬 The shop replied",
  th: "💬 ร้านตอบกลับแล้ว",
  ar: "💬 ردّ المتجر",
  km: "💬 ហាងបានឆ្លើយតប",
  id: "💬 Toko membalas",
  fil: "💬 Sumagot na ang shop"
};

async function sendPush(env, uid, text) {
  const sub = await fb(env, "GET", `push/${uid}`);
  if (!sub || !env.VAPID_PRIVATE) return "no-subscription";
  const endpoint = new URL(sub.endpoint);
  if (endpoint.protocol !== "https:" || !PUSH_HOSTS.test(endpoint.hostname)) return "bad-endpoint";
  const payload = JSON.stringify({ title: PUSH_TITLES[sub.lang] || PUSH_TITLES.vi, body: [...text].slice(0, 500).join("") });
  const r = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      TTL: "86400",
      Urgency: "high",
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      Authorization: await vapidAuth(JSON.parse(env.VAPID_PRIVATE), endpoint.origin)
    },
    body: await encryptPush(sub, new TextEncoder().encode(payload))
  });
  // Khách đã tắt thông báo hoặc gỡ web: xóa địa chỉ nhận cũ.
  if (r.status === 404 || r.status === 410) await fb(env, "DELETE", `push/${uid}`).catch(() => {});
  return r.status;
}

// salt và local chỉ truyền vào khi chạy thử.
async function encryptPush(sub, plaintext, salt = crypto.getRandomValues(new Uint8Array(16)), local) {
  const uaPublic = b64d(sub.p256dh);
  local = local || await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, local.privateKey, 256));
  const ikm = await hmac(await hmac(b64d(sub.auth), secret), concat(enc("WebPush: info\0"), uaPublic, asPublic, [1]));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc("Content-Encoding: aes128gcm\0"), [1]))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc("Content-Encoding: nonce\0"), [1]))).slice(0, 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concat(plaintext, [2])));
  // Đầu gói: salt | rs = 4096 | độ dài khóa = 65 | khóa công khai tạm
  return concat(salt, [0, 0, 16, 0], [65], asPublic, cipher);
}

async function vapidAuth(jwk, aud) {
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64e(enc(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64e(enc(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc(`${head}.${claims}`)));
  return `vapid t=${head}.${claims}.${b64e(sig)}, k=${b64e(concat([4], b64d(jwk.x), b64d(jwk.y)))}`;
}

async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
const enc = (s) => new TextEncoder().encode(s);
const b64d = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const b64e = (u) => btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// Bật chế độ chủ đề trong chat riêng và nối webhook. Gọi lại nhiều lần cũng không sao.
async function setup(url, env) {
  return {
    settings: await tg(env, "setMySettings", { has_topics_enabled: true, has_topic_sidebar: true }),
    webhook: await tg(env, "setWebhook", { url: `${url.origin}/tg`, secret_token: await hookSecret(env), allowed_updates: ["message"] }),
    me: await tg(env, "getMe", {}),
    hook: await tg(env, "getWebhookInfo", {})
  };
}

// ==================== BÁN TỰ ĐỘNG (thẻ màu tự help, trả bằng Binance) ====================
// Khách chọn gói -> POST /order: đơn có số tiền lẻ riêng THẤP hơn giá (gói $1 -> 0.999, 0.998...), giữ chỗ ở pay/m<phần nghìn đô>
// để 2 đơn chờ tiền không bao giờ trùng số tiền. Lịch sử Binance Pay (khóa chỉ đọc) không có ghi chú, nên số tiền là dấu của đơn.
// Mỗi phút: khớp tiền -> "paid"; chia đơn đều cho các máy đang Bật, đang kết nối, rảnh (bot/<key>/ctl/<máy>/job);
// máy làm xong thiếu, mất kết nối hay bị bỏ lệnh thì phần còn lại giao máy rảnh khác; khách đầy 100 lời mời thì máy tự dừng 5 phút.
const STATUS_URL = "https://raw.githubusercontent.com/Hodinhque-OkenShop/ShopTheMauOken/main/status.json";
const PAY_MS = 30 * 60000;     // khách có 30 phút để chuyển tiền
const STEP_MAX = 100;          // mỗi gói tối đa 100 đơn chờ tiền cùng lúc (giảm tối đa 0,100 đô)
const ONLINE_MS = 2 * 60000;   // máy ghi mỗi 15 giây; quá 2 phút không ghi thì không giao lệnh mới
const OFFLINE_MS = 5 * 60000;  // máy đang làm mà mất kết nối quá 5 phút thì giao phần còn lại cho máy khác
const STUCK_MS = 10 * 60000;   // đã trả tiền 10 phút mà chưa có máy nào nhận: báo chủ shop
const STALL_MS = 20 * 60000;   // máy giữ lệnh 20 phút mà không add thêm thẻ nào (bị bấm Dừng, kẹt): giao phần còn lại máy khác
const HOLD_MS = 5 * 60000;     // khách bấm "Tôi đã thanh toán" 5 phút mà chưa thấy đúng số tiền: ngâm đơn, chuyển shop xem
const GO_MS = 10 * 60000;      // trả tiền xong, khách chưa bấm "Tôi đã đọc, bắt đầu" thì 10 phút sau bot tự bắt đầu
const LANGS = ["vi", "en", "th", "ar", "km", "id", "fil"];
const jres = (v, status = 200) => Response.json(v, { status, headers: CORS });
const usdText = (milli) => (milli / 1000).toFixed(3);

// Tin gửi khách (hiện trong chat của khách như shop nhắn).
const SALE_MSG = {
  vi: {
    paid: (o) => `✅ Đã nhận ${usdText(o.amt)} USDT. Bot bắt đầu add ${o.cards} thẻ cho ${o.tag}. Trong lúc add, bạn vào Hay Day chấp nhận lời mời kết bạn liên tục (để quá 100 lời mời chưa nhận thì bot không add được).`,
    pause: () => "⏸ Bạn đang có 100 lời mời kết bạn chưa chấp nhận nên bot tạm dừng 5 phút. Vào Hay Day chấp nhận lời mời ngay. Sau 5 phút nếu vẫn đầy, các acc không add được vẫn tính vào đơn.",
    read: (o) => `✅ Đã nhận ${usdText(o.amt)} USDT cho đơn ${o.cards} thẻ → ${o.tag}. Mở web, đọc lưu ý rồi bấm "Tôi đã đọc, bắt đầu" để bot add. Sau 10 phút bot tự bắt đầu.`,
    held: (o) => `🧊 Chưa thấy khoản ${usdText(o.amt)} USDT đúng số lẻ cho đơn ${o.cards} thẻ → ${o.tag}. Đơn đã chuyển cho shop kiểm tra, shop sẽ trả lời bạn ngay trong khung chat này. Nếu bạn chuyển sai số tiền, gửi ảnh chụp giao dịch ở đây nhé.`,
    done: (o) => `🎉 Xong! Đã add ${o.sent} thẻ cho ${o.tag}. Bạn chấp nhận hết lời mời kết bạn rồi help đơn nhé.` + (o.full ? ` (${o.full} acc không add được vì bạn để đầy 100 lời mời, đã tính vào đơn.)` : "")
  },
  en: {
    paid: (o) => `✅ Received ${usdText(o.amt)} USDT. The bot is now adding ${o.cards} vouchers to ${o.tag}. While it adds, keep accepting friend requests in Hay Day (with more than 100 pending requests the bot cannot add you).`,
    pause: () => "⏸ You have 100 pending friend requests, so the bot pauses for 5 minutes. Accept the requests in Hay Day now. If your list is still full after 5 minutes, the accounts that cannot add you still count toward your order.",
    read: (o) => `✅ Received ${usdText(o.amt)} USDT for ${o.cards} vouchers → ${o.tag}. Open the website, read the notes and tap "I've read it, start" so the bot starts adding. After 10 minutes the bot starts by itself.`,
    held: (o) => `🧊 We haven't found a payment of exactly ${usdText(o.amt)} USDT for ${o.cards} vouchers → ${o.tag}. Your order has been passed to the shop to check; the shop will reply right here in this chat. If you sent a different amount, please send a screenshot of the transaction here.`,
    done: (o) => `🎉 Done! ${o.sent} vouchers added to ${o.tag}. Accept all friend requests, then help the orders.` + (o.full ? ` (${o.full} accounts could not add you because your request list was full; they count toward the order.)` : "")
  },
  th: {
    paid: (o) => `✅ ได้รับ ${usdText(o.amt)} USDT แล้ว บอทเริ่มแอด ${o.cards} vouchers ให้ ${o.tag} ระหว่างนี้กรุณากดยอมรับคำขอเป็นเพื่อนใน Hay Day อย่างต่อเนื่อง (ถ้ามีคำขอค้างเกิน 100 บอทจะแอดไม่ได้)`,
    pause: () => "⏸ คุณมีคำขอเป็นเพื่อนค้างอยู่ 100 รายการ บอทจึงหยุด 5 นาที กรุณาเข้า Hay Day กดยอมรับคำขอตอนนี้ ถ้าครบ 5 นาทีแล้วยังเต็ม บัญชีที่แอดไม่ได้จะยังนับรวมในออเดอร์",
    read: (o) => `✅ ได้รับ ${usdText(o.amt)} USDT สำหรับ ${o.cards} vouchers → ${o.tag} แล้ว เปิดเว็บ อ่านหมายเหตุ แล้วกด "อ่านแล้ว เริ่มเลย" เพื่อให้บอทเริ่มแอด ถ้าไม่กด บอทจะเริ่มเองหลัง 10 นาที`,
    held: (o) => `🧊 ยังไม่พบยอด ${usdText(o.amt)} USDT ที่ตรงทุกหลักสำหรับ ${o.cards} vouchers → ${o.tag} ออเดอร์ของคุณถูกส่งให้ร้านตรวจสอบแล้ว ร้านจะตอบในแชทนี้ ถ้าคุณโอนยอดไม่ตรง กรุณาส่งภาพหน้าจอการโอนที่นี่`,
    done: (o) => `🎉 เสร็จแล้ว! แอด ${o.sent} vouchers ให้ ${o.tag} แล้ว กรุณายอมรับคำขอเป็นเพื่อนทั้งหมดแล้วช่วยออเดอร์ได้เลย` + (o.full ? ` (${o.full} บัญชีแอดไม่ได้เพราะคำขอของคุณเต็ม และนับรวมในออเดอร์แล้ว)` : "")
  },
  ar: {
    paid: (o) => `✅ تم استلام ${usdText(o.amt)} USDT. بدأ البوت إضافة ${o.cards} vouchers إلى ${o.tag}. أثناء الإضافة استمر في قبول طلبات الصداقة في Hay Day (إذا تجاوزت الطلبات المعلقة 100 طلب لا يستطيع البوت إضافتك).`,
    pause: () => "⏸ لديك 100 طلب صداقة معلّق، لذلك توقف البوت 5 دقائق. ادخل Hay Day واقبل الطلبات الآن. إذا بقيت القائمة ممتلئة بعد 5 دقائق تُحسب الحسابات التي لم تستطع إضافتك ضمن طلبك.",
    read: (o) => `✅ تم استلام ${usdText(o.amt)} USDT مقابل ${o.cards} vouchers → ${o.tag}. افتح الموقع واقرأ الملاحظات ثم اضغط "قرأتها، ابدأ" ليبدأ البوت الإضافة. بعد 10 دقائق يبدأ البوت تلقائيًا.`,
    held: (o) => `🧊 لم نجد دفعة بمبلغ ${usdText(o.amt)} USDT بالضبط مقابل ${o.cards} vouchers → ${o.tag}. حُوِّل طلبك إلى المتجر للتحقق، وسيرد عليك المتجر هنا في هذه الدردشة. إذا أرسلت مبلغًا مختلفًا فأرسل لقطة شاشة للمعاملة هنا.`,
    done: (o) => `🎉 تم! أُضيف ${o.sent} vouchers إلى ${o.tag}. اقبل كل طلبات الصداقة ثم ساعد في الطلبات.` + (o.full ? ` (${o.full} حسابًا لم يستطع إضافتك لأن قائمة طلباتك كانت ممتلئة، وقد حُسبت ضمن الطلب.)` : "")
  },
  km: {
    paid: (o) => `✅ បានទទួល ${usdText(o.amt)} USDT ហើយ។ បូតចាប់ផ្តើមបន្ថែម ${o.cards} vouchers ទៅ ${o.tag}។ ពេលកំពុងបន្ថែម សូមចូល Hay Day ទទួលយកសំណើមិត្តជាបន្តបន្ទាប់ (បើមានសំណើរង់ចាំលើស 100 បូតមិនអាចបន្ថែមបានទេ)។`,
    pause: () => "⏸ អ្នកមានសំណើមិត្ត 100 មិនទាន់ទទួលយក ដូច្នេះបូតឈប់ 5 នាទី។ សូមចូល Hay Day ទទួលយកសំណើឥឡូវនេះ។ បើក្រោយ 5 នាទីនៅតែពេញ គណនីដែលមិនអាចបន្ថែមបាននឹងនៅតែរាប់ក្នុងការបញ្ជាទិញ។",
    read: (o) => `✅ បានទទួល ${usdText(o.amt)} USDT សម្រាប់ ${o.cards} vouchers → ${o.tag}។ សូមបើកគេហទំព័រ អានការណែនាំ រួចចុច "បានអានហើយ ចាប់ផ្តើម" ដើម្បីឱ្យបូតចាប់ផ្តើមបន្ថែម។ ក្រោយ 10 នាទី បូតនឹងចាប់ផ្តើមដោយខ្លួនឯង។`,
    held: (o) => `🧊 មិនទាន់ឃើញការបង់ប្រាក់ ${usdText(o.amt)} USDT ត្រូវគ្រប់ខ្ទង់សម្រាប់ ${o.cards} vouchers → ${o.tag} ទេ។ ការបញ្ជាទិញរបស់អ្នកត្រូវបានបញ្ជូនទៅហាងពិនិត្យ ហាងនឹងឆ្លើយអ្នកនៅក្នុងឆាតនេះ។ ប្រសិនបើអ្នកផ្ញើចំនួនខុស សូមផ្ញើរូបថតប្រតិបត្តិការនៅទីនេះ។`,
    done: (o) => `🎉 រួចរាល់! បានបន្ថែម ${o.sent} vouchers ទៅ ${o.tag}។ សូមទទួលយកសំណើមិត្តទាំងអស់ រួចជួយការបញ្ជាទិញ។` + (o.full ? ` (${o.full} គណនីមិនអាចបន្ថែមបាន ព្រោះសំណើរបស់អ្នកពេញ ហើយត្រូវបានរាប់ក្នុងការបញ្ជាទិញ។)` : "")
  },
  id: {
    paid: (o) => `✅ ${usdText(o.amt)} USDT sudah diterima. Bot mulai menambahkan ${o.cards} vouchers ke ${o.tag}. Selama proses, terus terima permintaan pertemanan di Hay Day (jika lebih dari 100 permintaan tertunda, bot tidak bisa menambahkanmu).`,
    pause: () => "⏸ Kamu punya 100 permintaan pertemanan tertunda, jadi bot berhenti 5 menit. Masuk ke Hay Day dan terima permintaannya sekarang. Jika setelah 5 menit masih penuh, akun yang tidak bisa menambahkanmu tetap dihitung dalam pesanan.",
    read: (o) => `✅ ${usdText(o.amt)} USDT untuk ${o.cards} vouchers → ${o.tag} sudah diterima. Buka website, baca catatannya, lalu ketuk "Sudah saya baca, mulai" agar bot mulai menambahkan. Setelah 10 menit bot mulai sendiri.`,
    held: (o) => `🧊 Pembayaran tepat ${usdText(o.amt)} USDT untuk ${o.cards} vouchers → ${o.tag} belum ditemukan. Pesananmu diteruskan ke toko untuk dicek; toko akan membalas di chat ini. Jika kamu mengirim nominal berbeda, kirim tangkapan layar transaksinya di sini.`,
    done: (o) => `🎉 Selesai! ${o.sent} vouchers sudah ditambahkan ke ${o.tag}. Terima semua permintaan pertemanan lalu bantu pesanannya.` + (o.full ? ` (${o.full} akun tidak bisa menambahkanmu karena daftar permintaanmu penuh, dan sudah dihitung dalam pesanan.)` : "")
  },
  fil: {
    paid: (o) => `✅ Natanggap na ang ${usdText(o.amt)} USDT. Sinimulan na ng bot ang pag-add ng ${o.cards} vouchers sa ${o.tag}. Habang nag-a-add, patuloy na tanggapin ang mga friend request sa Hay Day (kapag lumampas sa 100 ang nakabinbing request, hindi ka ma-a-add ng bot).`,
    pause: () => "⏸ May 100 kang nakabinbing friend request kaya huminto ang bot nang 5 minuto. Pumasok sa Hay Day at tanggapin ang mga request ngayon. Kung puno pa rin pagkalipas ng 5 minuto, bibilangin pa rin sa order ang mga account na hindi ka ma-add.",
    read: (o) => `✅ Natanggap ang ${usdText(o.amt)} USDT para sa ${o.cards} vouchers → ${o.tag}. Buksan ang website, basahin ang mga paalala, at i-tap ang "Nabasa ko na, simulan" para magsimula ang bot. Pagkalipas ng 10 minuto, kusang magsisimula ang bot.`,
    held: (o) => `🧊 Wala pang nakitang bayad na eksaktong ${usdText(o.amt)} USDT para sa ${o.cards} vouchers → ${o.tag}. Ipinasa ang order mo sa shop para suriin; sasagot ang shop dito mismo sa chat. Kung iba ang halagang naipadala mo, magpadala ng screenshot ng transaksyon dito.`,
    done: (o) => `🎉 Tapos na! Na-add ang ${o.sent} vouchers sa ${o.tag}. Tanggapin lahat ng friend request at saka i-help ang mga order.` + (o.full ? ` (${o.full} account ang hindi ka na-add dahil puno ang request list mo; kasama na ito sa order.)` : "")
  }
};

// Khách xác minh bằng phiên Firebase của chính họ (idToken). Có email khi khách đã đăng nhập bằng email + mã PIN.
async function tokenUser(token) {
  if (typeof token !== "string" || !token || token.length > 4096) return { uid: "" };
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${API_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken: token })
  });
  const d = await r.json().catch(() => ({}));
  const u = (r.ok && d.users && d.users[0]) || {};
  if (typeof u.localId !== "string" || !/^[A-Za-z0-9]{1,128}$/.test(u.localId)) return { uid: "" };
  return { uid: u.localId, email: typeof u.email === "string" ? u.email : "" };
}

// Gói Tự help có cài "Bán tự động" (status.json do admin lưu): giá $ và cách chia máy.
let pkgCache = null;
async function salePackages() {
  if (pkgCache && Date.now() - pkgCache.at < 60000) return pkgCache.list;
  const r = await fetch(STATUS_URL + "?t=" + Math.floor(Date.now() / 60000));
  const s = r.ok ? await r.json().catch(() => null) : null;
  const list = ((s && s.prices && s.prices["1"]) || []).filter(p => p && p.auto && Number.isInteger(p.cards) && p.cards > 0
    && p.usd > 0 && Number.isInteger(p.auto.m) && p.auto.m >= 1 && Number.isInteger(p.auto.per) && p.auto.per >= 3)
    .map(p => ({ cards: p.cards, usd: p.usd, m: p.auto.m, per: p.auto.per }));
  pkgCache = { at: Date.now(), list };
  return list;
}

async function fleetSnap(env) {
  const key = await fb(env, "GET", "botcfg/key");
  if (typeof key !== "string" || !/^[A-Za-z0-9]{32}$/.test(key)) return null;
  const [dev, ctl] = await Promise.all([fb(env, "GET", `bot/${key}/dev`), fb(env, "GET", `bot/${key}/ctl`)]);
  return { key, dev: dev || {}, ctl: ctl || {} };
}
const seen = (d, now, ms) => Boolean(d) && Number(d.at) > now - ms;
// Mỗi acc add 3 thẻ: "Thẻ mỗi máy" làm tròn lên bội số của 3.
const per3 = (per) => Math.ceil(per / 3) * 3;
// Số thẻ bot add cho đơn: đúng (máy x thẻ mỗi máy) admin cài, không bao giờ ít hơn số thẻ khách mua.
const goalOf = (o) => (o.m && o.per ? Math.max(o.cards, o.m * per3(o.per)) : o.cards);
const stockOf = (snap, id) => 3 * (Number(snap.dev[id] && snap.dev[id].st && snap.dev[id].st.d) || 0);
// Máy nhận được lệnh mới: đang Bật, đang kết nối, không còn lệnh chưa xong.
function phoneFree(snap, id, now, busy) {
  const c = snap.ctl[id] || {}, d = snap.dev[id] || {};
  if (c.on !== true || busy.has(id) || !seen(d, now, ONLINE_MS)) return false;
  return !c.job || Boolean(d.job && d.job.id === c.job.id && d.job.done);
}

// Thẻ còn bán được: thẻ sẵn sàng trên các máy đang Bật và kết nối, trừ phần các đơn chưa xong còn phải add.
function sellable(snap, open, now) {
  let have = 0;
  for (const id of Object.keys(snap.ctl)) if (snap.ctl[id].on === true && seen(snap.dev[id], now, ONLINE_MS)) have += stockOf(snap, id);
  for (const o of open) have -= Math.max(0, goalOf(o) - (o.sent || 0));
  return have;
}

// Số "Hôm nay shop còn N thẻ" ở đầu trang khách. Mỗi bản Worker nhớ 30 giây cho đỡ đọc Firebase.
let stockCache = null;
async function onStock(env) {
  if (!stockCache || Date.now() - stockCache.at > 30000) {
    const [snap, open] = await Promise.all([fleetSnap(env), openOrders(env)]);
    stockCache = { at: Date.now(), have: snap ? Math.max(0, sellable(snap, open, Date.now())) : 0 };
  }
  return jres({ have: stockCache.have });
}

// Đơn chưa xong (đang chờ tiền, bị ngâm, chờ máy, đang add, tạm dừng), cũ trước mới sau.
async function openOrders(env) {
  const r = await fetch(`${DB}/orders.json?orderBy=%22open%22&equalTo=true&auth=${encodeURIComponent(await botToken(env))}`);
  if (!r.ok) throw new Error(`firebase orders ${r.status}`);
  const all = (await r.json()) || {};
  return Object.keys(all).sort().map(id => ({ ...all[id], id }));
}

// Ghi một chỗ chỉ khi nó đang trống (hoặc stale(chỗ cũ) đúng): Firebase so ETag, 2 lần gọi cùng lúc thì 1 lần thắng.
async function fbClaim(env, path, value, stale) {
  const url = `${DB}/${path}.json?auth=${encodeURIComponent(await botToken(env))}`;
  const g = await fetch(url, { headers: { "X-Firebase-ETag": "true" } });
  if (!g.ok) throw new Error(`firebase GET ${path} ${g.status}`);
  const cur = await g.json();
  if (cur !== null && !(stale && stale(cur))) return false;
  const p = await fetch(url, { method: "PUT", headers: { "if-match": g.headers.get("ETag") || "", "Content-Type": "application/json" }, body: JSON.stringify(value) });
  if (p.status === 412) return false;
  if (!p.ok) throw new Error(`firebase PUT ${path} ${p.status}`);
  return true;
}

// ---------- Khách tạo đơn ----------
async function onOrder(request, env) {
  const b = (await request.json().catch(() => null)) || {};
  const { uid, email } = await tokenUser(b.token);
  if (!uid) return jres({ err: "auth" }, 401);
  if (!email) return jres({ err: "login" }, 401); // mua tự động phải đăng nhập email + mã PIN để xem lại đơn ở máy nào cũng được
  const tag = "#" + String(b.tag || "").trim().toUpperCase().replace(/^#+/, "");
  if (!/^#[0-9A-Z]{3,15}$/.test(tag)) return jres({ err: "tag" }, 400);
  const lang = LANGS.includes(b.lang) ? b.lang : "vi";
  const pkg = (await salePackages()).find(p => p.cards === Number(b.cards));
  if (!pkg) return jres({ err: "pkg" }, 400);

  const now = Date.now();
  const [snap, open] = await Promise.all([fleetSnap(env), openOrders(env)]);
  // Khách có nhiều đơn được, nhưng mỗi lúc chỉ 1 đơn chờ chuyển tiền: còn đơn đó thì trả lại đơn đó.
  // Tìm trong các đơn đang mở: luật Firebase chỉ cho chính khách đọc ordu/<uid>, Worker không đọc được.
  const waiting = open.find(o => o.uid === uid && o.st === "wait");
  if (waiting) { const { id, ...order } = waiting; return jres({ oid: id, order, existing: true }); }
  // Còn đủ thẻ không: thẻ sẵn sàng trên các máy đang Bật trừ phần các đơn khác còn đang chờ.
  if (!snap || sellable(snap, open, now) < goalOf(pkg)) return jres({ err: "stock" }, 409);

  // Số tiền lẻ: giá - 0,001, - 0,002 ... chỗ nào chưa có đơn chờ tiền thì lấy.
  const oid = "o" + now.toString(36) + Math.random().toString(36).slice(2, 6);
  const used = (await fb(env, "GET", "pay")) || {};
  const base = Math.round(pkg.usd * 1000);
  const stale = (cur) => !(cur && cur.exp > now);
  let amt = 0;
  for (let k = 1, tries = 0; k <= Math.min(STEP_MAX, base - 1) && tries < 4; k++) {
    if (used["m" + (base - k)] && !stale(used["m" + (base - k)])) continue;
    tries++;
    if (await fbClaim(env, `pay/m${base - k}`, { o: oid, exp: now + PAY_MS + 5 * 60000 }, stale)) { amt = base - k; break; }
  }
  if (!amt) return jres({ err: "busy" }, 503);
  const order = { uid, email, tag, cards: pkg.cards, usd: pkg.usd, amt, lang, at: now, exp: now + PAY_MS, st: "wait", open: true, src: "binance", m: pkg.m, per: pkg.per };
  await fb(env, "PATCH", "", { [`orders/${oid}`]: order });
  // Danh sách đơn của khách (Đơn của tôi). Luật Firebase cũ chỉ cho 1 mã đơn: khi đó ghi kiểu cũ.
  await fb(env, "PATCH", `ordu/${uid}`, { [oid]: now }).catch(() => fb(env, "PUT", `ordu/${uid}`, oid));
  return jres({ oid, order });
}

async function ownOrder(request) {
  const b = (await request.json().catch(() => null)) || {};
  const { uid } = await tokenUser(b.token);
  const oid = typeof b.oid === "string" && /^o[a-z0-9]{6,20}$/.test(b.oid) ? b.oid : "";
  return { uid, oid };
}

// ---------- Khách đọc lưu ý xong, bấm "Tôi đã đọc, bắt đầu": phút sau bot chia máy ----------
async function onOrderGo(request, env) {
  const { uid, oid } = await ownOrder(request);
  if (!uid || !oid) return jres({ err: "auth" }, 401);
  const o = await fb(env, "GET", `orders/${oid}`);
  if (!o || o.uid !== uid) return jres({ err: "notfound" }, 404);
  if (o.st === "paid" && !o.go) {
    o.go = Date.now();
    await fb(env, "PATCH", `orders/${oid}`, { go: o.go });
  }
  return jres({ oid, order: o });
}

// ---------- Khách bấm "Tôi đã thanh toán": xem Binance ngay (mỗi đơn tối đa 1 lần / 15 giây) ----------
// Lần bấm đầu ghi lại lúc bấm (cl): 5 phút sau vẫn chưa thấy đúng số tiền thì đơn bị ngâm (saleTick).
async function onOrderCheck(request, env) {
  const { uid, oid } = await ownOrder(request);
  if (!uid || !oid) return jres({ err: "auth" }, 401);
  let o = await fb(env, "GET", `orders/${oid}`);
  if (!o || o.uid !== uid) return jres({ err: "notfound" }, 404);
  const now = Date.now();
  if ((o.st === "wait" || o.st === "held") && !(o.chk > now - 15000)) {
    await fb(env, "PATCH", `orders/${oid}`, { chk: now, cl: o.cl || now });
    o.cl = o.cl || now;
    const upd = {};
    const r = await payCheck(env, [{ ...o, id: oid }], upd, now);
    if (Object.keys(upd).length) await fb(env, "PATCH", "", upd);
    o = await fb(env, "GET", `orders/${oid}`);
    if (r) o.binErr = true;
  }
  return jres({ oid, order: o });
}

async function onOrderCancel(request, env) {
  const { uid, oid } = await ownOrder(request);
  if (!uid || !oid) return jres({ err: "auth" }, 401);
  const o = await fb(env, "GET", `orders/${oid}`);
  if (!o || o.uid !== uid) return jres({ err: "notfound" }, 404);
  if (o.st !== "wait") return jres({ err: "state", order: o }, 409);
  const upd = { [`orders/${oid}/st`]: "cancel", [`orders/${oid}/open`]: null };
  const p = await fb(env, "GET", `pay/m${o.amt}`);
  if (p && p.o === oid) upd[`pay/m${o.amt}`] = null;
  await fb(env, "PATCH", "", upd);
  return jres({ ok: true });
}

// ---------- Binance Pay: lịch sử nhận tiền (khóa chỉ đọc, ký HMAC-SHA256) ----------
async function hmacHex(secret, msg) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)))].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function binancePays(env, since) {
  if (!env.BINANCE_KEY || !env.BINANCE_SECRET) throw new Error("chưa cài khóa Binance (BINANCE_KEY, BINANCE_SECRET)");
  const q = `startTime=${since}&limit=100&recvWindow=20000&timestamp=${Date.now()}`;
  const sig = await hmacHex(env.BINANCE_SECRET, q);
  let last = "";
  for (const host of ["api.binance.com", "api-gcp.binance.com"]) {
    const r = await fetch(`https://${host}/sapi/v1/pay/transactions?${q}&signature=${sig}`, { headers: { "X-MBX-APIKEY": env.BINANCE_KEY } });
    const d = await r.json().catch(() => null);
    if (r.ok && d && Array.isArray(d.data)) return d.data;
    last = `Binance ${r.status} ${(d && (d.msg || d.message)) || ""}`.trim();
  }
  throw new Error(last);
}

// Khớp tiền cho các đơn chờ: đúng USDT, đúng số tiền tới phần nghìn, chuyển trong lúc đơn còn hạn; mỗi giao dịch dùng 1 lần.
// Trả về lỗi Binance (nếu có) để báo admin; các thay đổi ghi vào upd.
async function payCheck(env, waits, upd, now) {
  if (!waits.length) return "";
  let txs;
  try {
    txs = await binancePays(env, Math.min(...waits.map(o => o.at)) - 120000);
    upd["salestat/bin"] = "ok";
  } catch (e) {
    upd["salestat/bin"] = String(e.message).slice(0, 300);
    upd["salestat/binAt"] = now;
    return upd["salestat/bin"];
  }
  upd["salestat/binAt"] = now;
  const usdt = txs.filter(t => t.currency === "USDT" && !/REFUND/i.test(String(t.orderType || "")));
  const used = new Set();
  const take = async (o, t, extra = {}) => {
    const tx = String(t.transactionId || "").replace(/[.#$\[\]\/]/g, "_").slice(0, 100);
    if (!tx || !(await fbClaim(env, `paytx/${tx}`, o.id))) return;
    o.paid = true;
    used.add(t);
    Object.assign(upd, {
      [`orders/${o.id}/st`]: "paid", [`orders/${o.id}/paidAt`]: now, [`orders/${o.id}/tx`]: tx,
      [`orders/${o.id}/payer`]: String((t.payerInfo && t.payerInfo.name) || "").slice(0, 60), [`pay/m${o.amt}`]: null, ...extra
    });
  };
  for (const t of usdt) {
    const a = Number(t.amount), milli = Math.round(a * 1000);
    if (!(a > 0) || Math.abs(a * 1000 - milli) > 1e-6) continue;
    const o = waits.find(w => !w.paid && w.amt === milli && t.transactionTime >= w.at - 120000 && t.transactionTime <= w.exp + 120000);
    if (o) await take(o, t);
  }
  // Khách làm tròn lên giá gói (trả 1 thay vì 0.999): vẫn nhận, nhưng chỉ khi chắc là khoản của đơn đó. Đơn đã bấm
  // "Tôi đã thanh toán" và là đơn duy nhất như vậy hợp khoản này: chuyển từ lúc tạo đơn tới 3 phút sau khi bấm, nhiều hơn
  // số lẻ của đơn mà không quá giá gói + 0,01, và không đơn chờ nào có đúng số tiền đó. Trả thiếu thì không nhận (shop xem).
  for (const t of usdt) {
    const a = Number(t.amount);
    if (used.has(t) || !(a > 0) || waits.some(w => !w.paid && w.amt === Math.round(a * 1000))) continue;
    const fits = waits.filter(w => w.cl && !w.paid && a * 1000 > w.amt && a * 1000 <= Math.round(Number(w.usd) * 1000) + 10
      && t.transactionTime >= w.at - 120000 && t.transactionTime <= w.cl + 3 * 60000);
    if (fits.length === 1) await take(fits[0], t, { [`orders/${fits[0].id}/paidAmt`]: String(t.amount).slice(0, 20) });
  }
  // Khách đã bấm "Tôi đã thanh toán" mà chưa khớp: lưu các khoản USDT nhận quanh lúc đó để shop dò khoản chuyển sai số tiền.
  for (const w of waits) {
    if (!w.cl || w.paid) continue;
    const near = usdt.filter(t => !used.has(t) && t.transactionTime >= w.at - 120000 && t.transactionTime <= w.cl + 10 * 60000).slice(0, 8)
      .map(t => ({ a: String(t.amount).slice(0, 20), t: Number(t.transactionTime) || 0, n: String((t.payerInfo && t.payerInfo.name) || "").slice(0, 60) }));
    if (JSON.stringify(near) !== JSON.stringify(w.near || [])) upd[`orders/${w.id}/near`] = near.length ? near : null;
  }
  return "";
}

// ---------- Mỗi phút ----------
async function saleTick(env) {
  const now = Date.now();
  const orders = await openOrders(env);
  const upd = {};
  // Đơn bị ngâm vẫn khớp tiền tiếp tới hết hạn (khách chuyển trễ đúng số tiền thì tự chạy); sau đó chờ shop xử lý.
  const waits = orders.filter(o => o.st === "wait" || (o.st === "held" && o.exp + 120000 > now));
  // Nobody is paying: still read Binance every 10 minutes, so the admin sees at once if the key or the region is refused.
  if (!waits.length && new Date(now).getUTCMinutes() % 10 === 0) await payCheck(env, [{ at: now, exp: now }], upd, now);
  if (!orders.length) {
    if (Object.keys(upd).length) await fb(env, "PATCH", "", upd);
    return;
  }
  await payCheck(env, waits, upd, now);
  for (const o of waits) {
    if (o.paid) { o.st = "paid"; o.paidAt = now; continue; }
    if (o.st !== "wait") continue;
    if (o.cl && o.cl < now - HOLD_MS) {
      Object.assign(upd, { [`orders/${o.id}/st`]: "held", [`orders/${o.id}/heldAt`]: now });
      o.st = "held";
    } else if (!o.cl && o.exp < now) {
      Object.assign(upd, { [`orders/${o.id}/st`]: "expired", [`orders/${o.id}/open`]: null });
      const p = await fb(env, "GET", `pay/m${o.amt}`);
      if (p && p.o === o.id) upd[`pay/m${o.amt}`] = null;
    }
  }
  const work = orders.filter(o => ["paid", "run", "pause", "cancel"].includes(o.st) && (o.st !== "paid" || started(o, now)));
  if (work.length) {
    const snap = await fleetSnap(env);
    if (snap) {
      const busy = new Set();
      for (const o of work) runOrder(o, snap, now, busy, upd);
    }
  }
  if (Object.keys(upd).length) await fb(env, "PATCH", "", upd);
  await saleNotify(env, orders, now);
}

// Đơn đã trả tiền được chia máy chưa: đơn shop tạo thì ngay; đơn khách thì sau khi khách bấm "Tôi đã đọc, bắt đầu" hoặc sau 10 phút.
const started = (o, now) => o.src === "admin" || Boolean(o.go) || o.paidAt < now - GO_MS || Object.keys(o.jobs || {}).length > 0;

// Một đơn đã trả tiền: cập nhật tiến độ từ các máy, giao phần chưa ai làm cho máy rảnh, kết thúc khi đủ.
function runOrder(o, snap, now, busy, upd) {
  const jobs = o.jobs || {}, goal = goalOf(o);
  const P = `orders/${o.id}/`;
  let sent = 0, out = 0, full = 0, pause = 0;
  for (const [d, j] of Object.entries(jobs)) {
    const c = snap.ctl[d] && snap.ctl[d].job, r = snap.dev[d] && snap.dev[d].job;
    if (!j.end) {
      if (r && r.id === j.id) {
        if (Number(r.sent) > (j.sent || 0)) j.mv = now;
        j.sent = Math.max(j.sent || 0, Number(r.sent) || 0);
        j.full = Number(r.full) || 0;
        if (r.done) { j.end = "done"; if (r.note) j.note = String(r.note).slice(0, 200); }
      }
      if (!j.end && (!c || c.id !== j.id)) j.end = "removed";            // admin bỏ lệnh / thay lệnh khác
      if (!j.end && !seen(snap.dev[d], now, OFFLINE_MS)) j.end = "offline";
      if (!j.end && snap.ctl[d]?.on !== true) j.end = "off";                // admin tắt máy giữa chừng
      if (!j.end && !(r && r.id === j.id && r.pause > now) && now - (j.mv || j.at) > STALL_MS) j.end = "stalled";
      if (!j.end && o.st === "cancel") j.end = "cancel";
      if (j.end && c && c.id === j.id) { upd[`bot/${snap.key}/ctl/${d}/job`] = null; snap.ctl[d].job = null; }
      if (!j.end) {
        busy.add(d);
        out += Math.max(0, j.n - j.sent);
        if (r && r.id === j.id && r.pause > now) pause = Math.max(pause, r.pause);
      }
    }
    sent += j.sent || 0;
    full += j.full || 0;
  }
  if (o.st === "cancel") {
    Object.assign(upd, { [P + "jobs"]: jobs, [P + "open"]: null, [P + "sent"]: sent });
    return;
  }
  if (sent >= goal) {
    Object.assign(upd, { [P + "jobs"]: jobs, [P + "st"]: "done", [P + "open"]: null, [P + "sent"]: sent, [P + "full"]: full, [P + "doneAt"]: now });
    Object.assign(o, { st: "done", sent, full });
    return;
  }
  // Phần chưa máy nào nhận: mỗi máy rảnh nhận đúng "Thẻ mỗi máy", máy nhiều farm sẵn sàng nhận trước.
  // Ít máy rảnh hơn thì máy xong phần mình nhận tiếp phần còn lại; máy ít farm chỉ nhận số farm nó có.
  let left = goal - sent - out;
  if (left > 0) {
    // Máy vừa kẹt với đơn này (bị bấm Dừng…) thì không giao lại đơn này cho nó.
    const free = Object.keys(snap.ctl).filter(id => phoneFree(snap, id, now, busy) && stockOf(snap, id) > 0 && !(jobs[id] && jobs[id].end === "stalled"))
      .sort((a, b) => stockOf(snap, b) - stockOf(snap, a));
    const per = per3(o.per || goal);
    for (const d of free) {
      if (left <= 0) break;
      const count = Math.min(per, per3(left), stockOf(snap, d));
      // Mã lệnh = thời điểm giao (mili giây): APK dùng nó để biết farm nào đã thử cho lệnh này.
      const job = { id: now + Object.keys(jobs).length, tag: o.tag, count };
      upd[`bot/${snap.key}/ctl/${d}/job`] = job;
      snap.ctl[d].job = job;
      // Lệnh cũ của máy này (đã xong) giữ dưới khóa khác để vẫn tính số thẻ đã add.
      if (jobs[d]) jobs[`${d}_${jobs[d].id}`] = jobs[d];
      jobs[d] = { id: job.id, n: count, sent: 0, at: now };
      busy.add(d);
      out += count;
      left -= count;
    }
  }
  const st = pause ? "pause" : out > 0 ? "run" : "paid";
  Object.assign(upd, { [P + "jobs"]: jobs, [P + "st"]: st, [P + "sent"]: sent, [P + "full"]: full, [P + "pause"]: pause || null });
  Object.assign(o, { st, sent, full, pause });
}

// Nhắn khách / báo chủ shop, mỗi việc 1 lần (đánh dấu trong đơn). Tối đa vài đơn mỗi phút cho vừa giới hạn của Cloudflare.
async function saleNotify(env, orders, now) {
  let budget = 3;
  for (const o of orders) {
    if (budget <= 0) break;
    const P = `orders/${o.id}/`, mark = {}, m = SALE_MSG[o.lang] || SALE_MSG.vi;
    const say = async (text) => { if (o.uid) await sayToCustomer(env, o, text); };
    const paidAlert = () => shopAlert(env, o, `💰 Đơn tự động ${o.id}: ${o.cards} thẻ cho ${o.tag} (${o.email}). Đã nhận ${usdText(o.amt)} USDT${o.payer ? " từ " + o.payer : ""}.`);
    try {
      if (o.st === "held" && !o.nHeld) {
        mark.nHeld = now;
        await say(m.held(o));
        await shopAlert(env, o, `🧊 Đơn bị ngâm ${o.id}: khách ${o.email} bấm "Tôi đã thanh toán" đơn ${o.cards} thẻ cho ${o.tag} nhưng 5 phút chưa thấy đúng ${usdText(o.amt)} USDT. Xem ở web: tab Chat và tạo đơn → 🧊 Đơn bị ngâm.`);
      }
      // Trả tiền xong: nhắn khách vào web đọc lưu ý rồi bấm bắt đầu (chưa bấm thì 10 phút sau bot tự chạy).
      if (o.st === "paid" && !started(o, now) && !o.nRead) {
        mark.nRead = now;
        await say(m.read(o));
        await paidAlert();
      }
      if (["paid", "run", "pause", "done"].includes(o.st) && started(o, now) && !o.nPaid) {
        mark.nPaid = now;
        await say(m.paid(o));
        if (o.src !== "admin" && !o.nRead) await paidAlert();
      }
      if (o.st === "pause" && o.pause > now && o.nPause !== o.pause) { mark.nPause = o.pause; await say(m.pause(o)); }
      if (o.st === "done" && !o.nDone) {
        mark.nDone = now;
        await say(m.done(o));
        await shopAlert(env, o, `✅ Xong đơn ${o.id}: add ${o.sent}/${goalOf(o)} thẻ cho ${o.tag} (gói ${o.cards} thẻ)` + (o.full ? `, ${o.full} acc không add được vì khách để đầy 100 lời mời (đã tính vào đơn)` : "") + ".");
      }
      if (o.st === "paid" && started(o, now) && (o.go || o.paidAt) < now - STUCK_MS && !o.nStuck && !Object.keys(o.jobs || {}).length) {
        mark.nStuck = now;
        await shopAlert(env, o, `⚠ Đơn ${o.id} (${o.cards} thẻ cho ${o.tag}) đã trả tiền hơn 10 phút mà chưa có máy rảnh để add. Bật thêm máy ở mục 📱 Máy.`);
      }
    } finally {
      if (Object.keys(mark).length) {
        budget--;
        await fb(env, "PATCH", P.slice(0, -1), mark).catch(() => {});
      }
    }
  }
}

async function sayToCustomer(env, o, text) {
  const ts = Date.now();
  await fb(env, "POST", `chats/${o.uid}/messages`, { sender: "admin", text: text.slice(0, 2000), ts });
  await fb(env, "PATCH", `chats/${o.uid}/meta`, { customerId: o.uid, email: o.email || "", lastMessage: text.slice(0, 2100), updatedAt: ts, adminReadTs: ts }).catch(() => {});
  await sendPush(env, o.uid, text).catch(() => {});
}

// Báo chủ shop: vào chủ đề Telegram của khách nếu có (đơn của khách), không thì vào chat chính.
async function shopAlert(env, o, text) {
  if (o.uid) return sendToTopic(env, o.uid, o.email, text).catch(() => {});
  return tg(env, "sendMessage", { chat_id: env.CHAT_ID, text }).catch(() => {});
}

// ---------- Công cụ ----------
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
}

// Mã bí mật Telegram gửi kèm mỗi update (và mã cho /tick), suy ra từ BOT_TOKEN nên không cần thêm Secret.
async function hookSecret(env, kind = "tg-webhook") {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(kind + ":" + env.BOT_TOKEN));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join("");
}

// Firebase bằng tài khoản riêng của bot; luật Firebase chỉ cho nó gửi tin của shop và giữ bảng chủ đề tg/.
let session = null;
async function botToken(env, fresh) {
  if (!fresh && session && Date.now() < session.exp) return session.token;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: BOT_EMAIL, password: env.BOT_FB_PASSWORD, returnSecureToken: true })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("bot sign-in " + (d.error?.message || r.status));
  session = { token: d.idToken, exp: Date.now() + (Number(d.expiresIn || 3600) - 300) * 1000 };
  return session.token;
}

async function fb(env, method, path, body) {
  const run = async (fresh) => fetch(`${DB}/${path}.json?auth=${encodeURIComponent(await botToken(env, fresh))}`, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  });
  let r = await run(false);
  if (r.status === 401) r = await run(true);
  if (!r.ok) throw new Error(`firebase ${method} ${r.status}`);
  return r.json();
}
