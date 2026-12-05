import { runSandbox } from "./sandbox-worker.mjs";

const write = process.stdout.write.bind(process.stdout);
const exit = process.exit.bind(process);
const stringify = JSON.stringify;
const MAX_STDIN_BYTES = 2 * 1024 * 1024;
let input = "";
let inputBytes = 0;
let overflowed = false;

process.stdin.setEncoding("utf8");
process.stdin.on("error", () => exit(1));
process.stdin.on("data", chunk => {
  if (overflowed) return;
  inputBytes += Buffer.byteLength(chunk, "utf8");
  if (inputBytes > MAX_STDIN_BYTES) {
    overflowed = true;
    write("\n" + stringify({ ok: false, error: "Sandbox payload exceeded size limit" }) + "\n", () => exit(1));
    return;
  }
  input += chunk;
});
process.stdin.on("end", () => {
  if (overflowed) return;
  let payload;
  try {
    payload = JSON.parse(input);
  } catch {
    write("\n" + stringify({ ok: false, error: "Invalid sandbox payload" }) + "\n", () => exit(1));
    return;
  }
  if (!payload || typeof payload !== "object" || typeof payload.nonce !== "string") {
    write("\n" + stringify({ ok: false, error: "Malformed sandbox payload" }) + "\n", () => exit(1));
    return;
  }
  runSandbox(payload).then(result => {
    write("\n" + stringify({ ...result, nonce: payload.nonce }) + "\n", () => exit(0));
  }).catch(err => {
    const msg = err?.name && err?.message ? `${err.name}: ${err.message}` : String(err?.message || err);
    write("\n" + stringify({ ok: false, error: msg, nonce: payload.nonce }) + "\n", () => exit(0));
  });
});
