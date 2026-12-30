// Khóa bảo mật của trang (Content-Security-Policy): trình duyệt chỉ chạy đúng các đoạn script có trong file này, và chỉ gọi tới
// các máy chủ shop dùng. Kẻ xấu chèn được chữ lạ vào trang thì script lạ vẫn không chạy.
// Sửa <script> trong index.html hoặc api.html xong PHẢI chạy: node csp.mjs   (kiểm tra: node csp.mjs --check). Quên thì trang không chạy.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const WORKER = "https://hayday-notify.okenshop-hayday.workers.dev";
const POLICY = {
  "index.html": (js) => [
    "default-src 'none'", `script-src ${js}`, "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "font-src https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://res.cloudinary.com", "media-src 'self' blob: https://res.cloudinary.com",
    `connect-src 'self' https://*.firebasedatabase.app https://identitytoolkit.googleapis.com https://securetoken.googleapis.com ${WORKER} https://api.cloudinary.com https://api.github.com`,
    "frame-src 'self'", "worker-src 'self'", "manifest-src 'self'", "form-action 'self'", "base-uri 'none'", "object-src 'none'"
  ],
  "api.html": (js) => [
    "default-src 'none'", `script-src ${js}`, "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "font-src https://fonts.gstatic.com",
    "img-src 'self' data:", `connect-src ${WORKER}`, "form-action 'self'", "base-uri 'none'", "object-src 'none'"
  ]
};
const check = process.argv.includes("--check");
let bad = 0;
for (const [file, policy] of Object.entries(POLICY)) {
  const path = new URL(file, import.meta.url), raw = readFileSync(path, "utf8");
  // Trình duyệt đổi CRLF thành LF trước khi băm.
  const js = [...raw.replace(/\r\n/g, "\n").matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => `'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`).join(" ");
  const tag = `<meta http-equiv="Content-Security-Policy" content="${policy(js).join("; ")}">`;
  const next = raw.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, () => tag);
  if (!raw.includes("Content-Security-Policy")) throw new Error(`${file}: thiếu thẻ meta Content-Security-Policy`);
  if (next === raw) continue;
  bad++;
  if (!check) writeFileSync(path, next);
  console.log(`${file}: ${check ? "CSP cũ, chạy node csp.mjs" : "đã cập nhật CSP"}`);
}
process.exitCode = check && bad ? 1 : 0;
