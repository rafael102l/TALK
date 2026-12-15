const fs = require("fs");
const { spawnSync } = require("child_process");

function resolveBin() {
  try {
    return require("ffmpeg-static");
  } catch (error) {
    console.error("ffmpeg-static is not installed:", error.message);
    process.exit(1);
  }
}

let bin = resolveBin();
if (!bin || !fs.existsSync(bin)) {
  let install;
  try {
    install = require.resolve("ffmpeg-static/install.js");
  } catch (error) {
    console.error("ffmpeg install script missing:", error.message);
    process.exit(1);
  }
  const run = spawnSync(process.execPath, [install], { stdio: "inherit" });
  if (run.status) process.exit(run.status || 1);
  bin = resolveBin();
}
if (!bin || !fs.existsSync(bin)) {
  console.error("ffmpeg binary was not downloaded:", bin);
  process.exit(1);
}
try {
  fs.chmodSync(bin, 0o755);
} catch {
  /* Windows has no executable bit */
}
console.log("ffmpeg ready", bin);
