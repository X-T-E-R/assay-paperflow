import { readFile } from "node:fs/promises";

const [file] = process.argv.slice(2);
try {
  const raw = await readFile(file, "utf8");
  if (raw.includes("\r") || !raw.endsWith("\n")) throw new Error("non-canonical framing");
  const events = raw.slice(0, -1).split("\n").map((line) => JSON.parse(line));
  if (events.some((event, index) => event.seq !== index + 1)) throw new Error("non-contiguous sequence");
  process.stdout.write(JSON.stringify({ ok: true, count: events.length, last: events.at(-1)?.kind }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, message: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 2;
}
