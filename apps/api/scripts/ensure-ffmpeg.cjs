const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

function ready(bin) {
  if (!bin || !fs.existsSync(bin)) return false;
  try {
    fs.chmodSync(bin, 0o755);
  } catch {
    /* Windows has no executable bit */
  }
  console.log("ffmpeg ready", bin);
  return true;
}

const vendor = path.join(__dirname, "..", "vendor", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
if (ready(process.env.FFMPEG_BIN) || ready(vendor)) process.exit(0);
try {
  if (ready(require("ffmpeg-static"))) process.exit(0);
} catch {
  /* installed by the build when the package is present */
}
const fetched = spawnSync(process.execPath, [path.join(__dirname, "fetch-ffmpeg.cjs")], { stdio: "inherit" });
if (fetched.status) process.exit(fetched.status || 1);
if (ready(process.env.FFMPEG_BIN) || ready(vendor)) process.exit(0);
console.error("ffmpeg binary was not downloaded:", vendor);
process.exit(1);
