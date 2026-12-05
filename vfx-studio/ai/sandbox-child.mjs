import { runSandbox } from "./sandbox-worker.mjs";

const write = process.stdout.write.bind(process.stdout);
const exit = process.exit.bind(process);
const stringify = JSON.stringify;
let input = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  input += chunk;
});
process.stdin.on("end", () => {
  let payload;
  try {
    payload = JSON.parse(input);
  } catch {
    write(stringify({ ok: false, error: "Invalid sandbox payload" }) + "\n", () => exit(1));
    return;
  }
  runSandbox(payload).then(result => {
    write(stringify({ ...result, nonce: payload.nonce }) + "\n", () => exit(0));
  }).catch(err => {
    const msg = err?.name && err?.message ? `${err.name}: ${err.message}` : String(err?.message || err);
    write(stringify({ ok: false, error: msg, nonce: payload.nonce }) + "\n", () => exit(0));
  });
});
