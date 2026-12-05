// This process can observe the event loop when Aadi itself cannot run a timer.
// A matching PID and two consecutive samples protect startup and phone wakeup.
const fs = require("node:fs");
const path = require("node:path");

function symptom(beat, now) {
  const p = beat.progress;
  if (!p || p.draining) return "";
  if (now - Date.parse(beat.at) > 90_000) return "event-loop";
  if (p.poll === "polling" && now > p.pollAt + (p.pollTimeoutMs || 45_000) + 30_000) return "poll";
  if (p.failuresSince && now - p.failuresSince > 60_000) return "network";
  if (p.poll === "backpressure") return "backpressure";
  return "";
}

function observer(notify, signal) {
  let previous = "";
  let reported = "";
  let terminationRequested = false;
  return (beat, now) => {
    const state = symptom(beat, now);
    if (state === previous && state !== reported) {
      reported = state;
      notify(state || "recovered");
      if (state === "poll") signal("SIGUSR2");
    }
    if (state === "event-loop" && state === previous && !terminationRequested && !beat.progress.writes) {
      terminationRequested = true;
      signal("SIGTERM");
    }
    previous = state;
  };
}
module.exports = { observer };

if (require.main === module) {
  const [dir, pidText] = process.argv.slice(2);
  const pid = Number(pidText);
  const parent = process.ppid;
  const inspect = observer(
    state => console.log(new Date().toISOString(), "supervisor health", state, "pid", pid),
    signal => process.kill(pid, signal),
  );
  setInterval(() => {
    if (process.ppid !== parent) process.exit(0);
    try {
      const info = fs.readFileSync(path.join(dir, "supervisor/app.pid"), "utf8");
      if (!info.split("\n").includes("pid=" + pid)) process.exit(0);
      const beat = JSON.parse(fs.readFileSync(path.join(dir, ".aadi-heartbeat"), "utf8"));
      if (beat.pid === pid) inspect(beat, Date.now());
    } catch { /* child exited or its first heartbeat is still pending */ }
  }, 30_000);
}
