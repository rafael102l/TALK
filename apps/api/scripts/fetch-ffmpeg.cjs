const { createWriteStream, existsSync, mkdirSync, renameSync, statSync, chmodSync } = require("fs");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { createGunzip } = require("zlib");
const { join, resolve } = require("path");
const { platform, arch } = require("os");

const release = "b6.1.1";
const fileName = platform() === "win32" ? "ffmpeg.exe" : "ffmpeg";
const dest = resolve(__dirname, "..", "vendor", fileName);

async function main() {
  if (existsSync(dest) && statSync(dest).size > 1_000_000) {
    console.log("ffmpeg present", dest);
    return;
  }
  mkdirSync(join(dest, ".."), { recursive: true });
  const url = `https://github.com/eugeneware/ffmpeg-static/releases/download/${release}/ffmpeg-${platform()}-${arch()}.gz`;
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(180000) });
  if (!response.ok || !response.body) {
    console.error("ffmpeg download failed", response.status, url);
    process.exit(1);
  }
  const part = `${dest}.part`;
  await pipeline(Readable.fromWeb(response.body), createGunzip(), createWriteStream(part));
  renameSync(part, dest);
  try {
    chmodSync(dest, 0o755);
  } catch {
    /* Windows has no executable bit */
  }
  if (!existsSync(dest) || statSync(dest).size < 1_000_000) {
    console.error("ffmpeg download was empty", dest);
    process.exit(1);
  }
  console.log("ffmpeg fetched", dest);
}

main().catch((error) => {
  console.error("ffmpeg download failed:", error.message);
  process.exit(1);
});
