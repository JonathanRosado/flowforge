import { appendEvent } from "../../scripts/lib/state-log.mjs";

const [stateFile, workerIdStr, countStr] = process.argv.slice(2);
const workerId = Number(workerIdStr);
const count = Number(countStr);

if (!Number.isInteger(workerId) || !Number.isInteger(count)) {
  console.error("usage: state-log-concurrent-worker.mjs <file> <workerId> <count>");
  process.exit(2);
}

try {
  for (let i = 0; i < count; i++) {
    appendEvent(stateFile, {
      phase: "A",
      event_type: "concurrent_write",
      owner: `worker-${workerId}`,
      extra: { worker: workerId, i },
    });
  }
  process.exit(0);
} catch (err) {
  console.error(`worker-${workerId} failed: ${err.stack ?? err.message}`);
  process.exit(1);
}
