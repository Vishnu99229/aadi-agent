// Child of the supervisor. Only a matching process with the new heartbeat and
// installed signal handlers is eligible. A sleeping phone gets a second sample.
const fs = require("node:fs");
const path = require("node:path");
function symptom(beat, now) {
  const p = beat.progress;
  if (!p || p.draining) return "";
  if (now - Date.parse(beat.at) > 90_000) return "event-loop";
  if (p.poll === "polling" && now - p.pollAt > 75_000) return "poll";
  if (p.poll === "backoff") return "network";
  return "";
}
module.exports = { symptom };
if (require.main === module) {
  const [dir, pidText] = process.argv.slice(2);
  const pid = Number(pidText), parent = process.ppid;
  let previous = "", reported = "", recovered = false;
  setInterval(() => {
    if (process.ppid !== parent) process.exit(0);
    try {
      const info = fs.readFileSync(path.join(dir,"supervisor/app.pid"),"utf8");
      if (!info.split("\n").includes("pid=" + pid)) process.exit(0);
      const beat = JSON.parse(fs.readFileSync(path.join(dir,".aadi-heartbeat"),"utf8"));
      if (beat.pid !== pid) return;
      const state = symptom(beat, Date.now());
      if (state === previous && state !== reported) {
        console.log(new Date().toISOString(), "supervisor health", state || "recovered", "pid", pid);
        reported = state;
        if (state === "poll") process.kill(pid, "SIGUSR2");
        if (state === "event-loop" && !recovered && !beat.progress.writes) {
          recovered = true;
          process.kill(pid, "SIGTERM");
        }
      }
      previous = state;
    } catch { /* process exit, heartbeat replacement or an older release */ }
  }, 30_000);
}
