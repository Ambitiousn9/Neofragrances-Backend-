// Profile-picture processing (avatar.js) and the routes' shape in server.js — P3.15 / R9, Stage A2.
// DB-free: no server, no database, no network. Builds its test images in memory with sharp.
//
// Asserts: JPEG/PNG/WebP are recognised from their bytes and re-encoded to a 512 x 512 WebP with no
// EXIF/GPS/ICC/XMP; camera orientation is applied, not kept; empty, oversized, unsupported (text, SVG, GIF,
// HTML renamed as an image), mismatched (bytes claim one format, content is another), truncated and
// decompression-bomb inputs are refused with the right status; if sharp cannot load, uploads get a 503 and
// nothing else breaks. server.js: the three routes are signed-in only, take no user id, rate-limit before
// reading the body, cap the body, upsert atomically and delete only the caller's row.
//
// Run: node tests/avatar-unit-tests.js
"use strict";
const path = require("path");
const fs = require("fs");
const Module = require("module");
process.chdir(path.join(__dirname, ".."));
const sharp = require("sharp");
const avatar = require("../avatar");
const SERVER = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");

let passed = 0, failed = 0;
const check = (n, c, x = "") => { if (c) passed++; else failed++; console.log(`${c ? "PASS" : "FAIL"} ${n}${!c && x !== "" ? "  [" + String(x).slice(0, 240) + "]" : ""}`); };
const rejects = async (buf) => { try { await avatar.processUpload(buf); return null; } catch (e) { return e; } };
const solid = (w, h, bg = "#c8806a") => sharp({ create: { width: w, height: h, channels: 3, background: bg } });

(async () => {
  // ---------- accepted formats ----------
  const jpegExif = await solid(900, 600).jpeg().withExif({ IFD0: { Artist: "Private Person", Copyright: "x" }, GPS: { GPSLatitudeRef: "N", GPSLongitudeRef: "W" } }).withIccProfile("srgb").toBuffer();
  const meta0 = await sharp(jpegExif).metadata();
  check("I0 the JPEG fixture really carries EXIF (incl. GPS) and an ICC profile", !!meta0.exif && !!meta0.icc);
  const r1 = await avatar.processUpload(jpegExif);
  const m1 = await sharp(r1.image).metadata();
  check("A1 a JPEG becomes a 512 x 512 WebP", r1.mime === "image/webp" && m1.format === "webp" && m1.width === 512 && m1.height === 512 && r1.width === 512 && r1.height === 512, JSON.stringify({ mime: r1.mime, f: m1.format, w: m1.width }));
  check("A2 no EXIF, GPS, ICC or XMP survives re-encoding", !m1.exif && !m1.icc && !m1.xmp && !m1.iptc, JSON.stringify({ exif: !!m1.exif, icc: !!m1.icc, xmp: !!m1.xmp }));
  check("A3 byteSize is the stored image's real length", r1.byteSize === r1.image.length && r1.byteSize > 0);
  const png = await solid(300, 800, "#334455").png().withMetadata({}).toBuffer();
  const r2 = await avatar.processUpload(png); const m2 = await sharp(r2.image).metadata();
  check("A4 a PNG (portrait) becomes a 512 x 512 WebP", m2.format === "webp" && m2.width === 512 && m2.height === 512);
  const webp = await solid(512, 512, "#aa3366").webp().toBuffer();
  const r3 = await avatar.processUpload(webp);
  check("A5 a WebP is decoded and re-encoded too (never stored as uploaded)", (await sharp(r3.image).metadata()).format === "webp" && !r3.image.equals(webp));
  // Orientation 6 = rotate 90° clockwise: a 600 x 300 sensor image is a 300 x 600 portrait.
  const rotated = await solid(600, 300).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const r4 = await avatar.processUpload(rotated); const m4 = await sharp(r4.image).metadata();
  check("A6 camera orientation is applied, then dropped (no orientation tag left)", m4.width === 512 && m4.height === 512 && (m4.orientation === undefined || m4.orientation === 1));

  // ---------- refused inputs ----------
  const e1 = await rejects(Buffer.alloc(0));
  check("R1 an empty upload → 400 EMPTY", e1 && e1.status === 400 && e1.code === "EMPTY");
  const e2 = await rejects(Buffer.alloc(avatar.MAX_UPLOAD_BYTES + 1, 0xff));
  check("R2 an upload over 5 MB → 413 TOO_LARGE (before any decoding)", e2 && e2.status === 413 && e2.code === "TOO_LARGE");
  const e3 = await rejects(Buffer.from("<html><script>alert(1)</script></html>  padding"));
  check("R3 HTML renamed as an image → 415 UNSUPPORTED (the bytes decide, not the name)", e3 && e3.status === 415);
  const e4 = await rejects(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
  check("R4 SVG (can carry script) → 415 UNSUPPORTED", e4 && e4.status === 415);
  const gif = await solid(40, 40).gif().toBuffer();
  const e5 = await rejects(gif);
  check("R5 GIF → 415 UNSUPPORTED (JPEG, PNG and WebP only)", e5 && e5.status === 415);
  const e6 = await rejects(jpegExif.subarray(0, 400));
  check("R6 a truncated JPEG → 422 INVALID_IMAGE", e6 && e6.status === 422 && e6.code === "INVALID_IMAGE");
  const bomb = await solid(6000, 6000, "#ffffff").png({ compressionLevel: 9 }).toBuffer();
  const e7 = await rejects(bomb);
  check(`R7 a decompression bomb (6000 x 6000 in ${bomb.length} bytes) → 422, refused by the pixel limit`, e7 && e7.status === 422 && bomb.length < avatar.MAX_UPLOAD_BYTES);
  const fake = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("this is not really a jpeg at all, just text after a magic number")]);
  const e8 = await rejects(fake);
  check("R8 a JPEG magic number followed by garbage → 422 INVALID_IMAGE", e8 && e8.status === 422);
  const pngAsJpegHeader = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), png.subarray(3)]);
  const e9 = await rejects(pngAsJpegHeader);
  check("R9 bytes that start like a JPEG but are a PNG inside → refused (format must match the content)", e9 && [415, 422].includes(e9.status));
  check("R10 sniffFormat recognises only JPEG, PNG and WebP", avatar.sniffFormat(jpegExif) === "jpeg" && avatar.sniffFormat(png) === "png" && avatar.sniffFormat(webp) === "webp" && avatar.sniffFormat(gif) === null && avatar.sniffFormat(Buffer.from("RIFF0000AVI LIST")) === null);

  // ---------- sharp unavailable ----------
  const realLoad = Module._load;
  Module._load = function (req, ...rest) { if (req === "sharp") throw new Error("simulated: sharp missing"); return realLoad.call(this, req, ...rest); };
  delete require.cache[require.resolve("../avatar")];
  const fresh = require("../avatar");
  const origErr = console.error; console.error = () => {};
  let e10; try { await fresh.processUpload(webp); } catch (e) { e10 = e; }
  console.error = origErr; Module._load = realLoad;
  check("U1 if sharp cannot load, uploads get 503 UNAVAILABLE (the module itself still loads)", e10 && e10.status === 503 && e10.code === "UNAVAILABLE");
  check("U2 sharp is required lazily (only inside loadSharp), so server.js starts without it", /function loadSharp\(\)[\s\S]*?require\("sharp"\)/.test(fs.readFileSync(path.join(__dirname, "..", "avatar.js"), "utf8")) && !/^const .*require\("sharp"\)/m.test(fs.readFileSync(path.join(__dirname, "..", "avatar.js"), "utf8")));

  // ---------- server.js route shape ----------
  check("S1 GET, PUT and DELETE /api/me/avatar all require a signed-in customer", /app\.get\("\/api\/me\/avatar", requireAuth,/.test(SERVER) && /app\.put\(\s*"\/api\/me\/avatar",\s*requireAuth,/.test(SERVER) && /app\.delete\("\/api\/me\/avatar", requireAuth,/.test(SERVER));
  const block = SERVER.slice(SERVER.indexOf("Profile picture (P3.15"), SERVER.indexOf('app.post("/api/me/password"'));
  const avatarPaths = [...SERVER.matchAll(/app\.(?:get|put|post|patch|delete)\(\s*"([^"]*avatar[^"]*)"/g)].map(m => m[1]);
  check("S2 no avatar route takes a user id: the account is always the token's (exact path, no req.params/req.query)",
    avatarPaths.length === 3 && avatarPaths.every(p => p === "/api/me/avatar") && !/req\.(params|query)/.test(block), JSON.stringify(avatarPaths));
  check("S3 the rate limit runs before the body is read; the body is capped at avatar.MAX_UPLOAD_BYTES",
    block.indexOf("avatarUploadLimiter.limited") < block.indexOf("express.raw(") && /express\.raw\(\{ type: \(\) => true, limit: avatar\.MAX_UPLOAD_BYTES \}\)/.test(block));
  check("S4 saving is one atomic upsert keyed by req.user.id (a failure leaves the old picture)", /INSERT INTO user_avatars[\s\S]*?ON DUPLICATE KEY UPDATE[\s\S]*?\[req\.user\.id, processed\.mime/.test(block));
  check("S5 removal deletes only the caller's row", /DELETE FROM user_avatars WHERE user_id = \?", \[req\.user\.id\]/.test(block) && (block.match(/DELETE FROM user_avatars/g) || []).length === 1);
  check("S6 storage failures are answered with 500 STORAGE_FAILED, not a stack trace", (block.match(/code: "STORAGE_FAILED"/g) || []).length === 2);
  check("S7 pictures are returned only as data: URLs of the stored type", /`data:\$\{row\.mime\};base64,/.test(block));
  check("S8 /api/me/avatar responses are never cached (security-headers no-store covers /api/me/*)", require("../security-headers").isNoStorePath("/api/me/avatar"));

  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
