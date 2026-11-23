// avatar.js — customer profile-picture processing (P3.15 / R9, Stage A2, 2026-11-23).
//
// Every upload is fully decoded and re-encoded by sharp (owner decision: server-side processing), so
// what is stored is always a fresh 512 x 512 WebP with NO metadata (EXIF/GPS/ICC/XMP are not copied).
// The accepted input formats are recognised from the file's own bytes (magic numbers), never from a
// file name or a browser-supplied MIME type. sharp is loaded lazily: if it cannot load on a host, only
// the picture routes report "temporarily unavailable" — the rest of the API keeps running.

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;      // raw upload cap (checked before decoding)
const MAX_INPUT_PIXELS = 24 * 1000 * 1000;     // decompression-bomb guard (e.g. 6000 x 4000)
const OUTPUT_SIZE = 512;                        // stored picture: square, this many pixels a side
const OUTPUT_QUALITY = 82;
const STORED_MIME = "image/webp";

let sharpModule; // undefined = not tried yet, null = failed to load
function loadSharp() {
  if (sharpModule === undefined) {
    try { sharpModule = require("sharp"); } catch (err) { console.error("sharp could not be loaded:", err.message); sharpModule = null; }
  }
  return sharpModule;
}

// Content sniffing: JPEG, PNG and WebP only (what phone cameras and browsers produce).
function sniffFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}

class AvatarError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// Returns { image, mime, width, height, byteSize } or throws AvatarError.
async function processUpload(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) throw new AvatarError(400, "EMPTY", "Please choose an image to upload.");
  if (buf.length > MAX_UPLOAD_BYTES) throw new AvatarError(413, "TOO_LARGE", "That image is too large. Please choose one under 5 MB.");
  const format = sniffFormat(buf);
  if (!format) throw new AvatarError(415, "UNSUPPORTED", "Please upload a JPEG, PNG or WebP image.");
  const sharp = loadSharp();
  if (!sharp) throw new AvatarError(503, "UNAVAILABLE", "Profile pictures are temporarily unavailable. Please try again later.");
  try {
    const input = sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error", animated: false });
    const meta = await input.metadata();
    if (meta.format !== format) throw new AvatarError(415, "UNSUPPORTED", "Please upload a JPEG, PNG or WebP image.");
    const image = await input
      .rotate() // apply the camera's orientation, then drop it with the rest of the metadata
      .resize(OUTPUT_SIZE, OUTPUT_SIZE, { fit: "cover", position: "attention" })
      .webp({ quality: OUTPUT_QUALITY })
      .toBuffer();
    return { image, mime: STORED_MIME, width: OUTPUT_SIZE, height: OUTPUT_SIZE, byteSize: image.length };
  } catch (err) {
    if (err instanceof AvatarError) throw err;
    // sharp could not decode it: corrupt, truncated, over the pixel limit, or not really an image.
    throw new AvatarError(422, "INVALID_IMAGE", "We couldn't read that image. Please try a different photo.");
  }
}

module.exports = { processUpload, sniffFormat, AvatarError, MAX_UPLOAD_BYTES, MAX_INPUT_PIXELS, OUTPUT_SIZE, STORED_MIME, _loadSharp: loadSharp };
