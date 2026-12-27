// Cloudflare Worker của shop: nối chat trên web với Telegram.
// - Khách nhắn trên web: bot báo vào chủ đề (topic) riêng của khách đó trong chat của bot với chủ shop.
// - Chủ shop nhắn trong chủ đề đó: tin hiện trên web như shop trả lời.
// Code này chạy trên Cloudflare (không phải GitHub Pages). Cần trên Cloudflare:
//   BOT_TOKEN (Secret):       mã bot nhận từ @BotFather
//   CHAT_ID:                  số ID Telegram của chủ shop (lấy từ @userinfobot)
//   BOT_FB_PASSWORD (Secret): mật khẩu tài khoản Firebase riêng của bot (BOT_EMAIL bên dưới)
//   VAPID_PRIVATE (Secret):   khóa bí mật (JWK) để gửi thông báo về máy khách; khóa công khai nằm trong index.html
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
    if (url.pathname === "/setup") return Response.json(await setup(url, env));
    if (request.method !== "POST") return new Response("OK", { headers: CORS });
    try {
      if (url.pathname === "/push") return await onAdminReply(request, env);
      if (url.pathname === "/x") return await onTransfer(request, env);
      return await onCustomerMessage(request, env);
    } catch (e) {
      return new Response("error: " + e.message, { status: 500, headers: CORS });
    }
  }
};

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

// ---------- Công cụ ----------
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
}

// Mã bí mật Telegram gửi kèm mỗi update, suy ra từ BOT_TOKEN nên không cần thêm Secret.
async function hookSecret(env) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("tg-webhook:" + env.BOT_TOKEN));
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
