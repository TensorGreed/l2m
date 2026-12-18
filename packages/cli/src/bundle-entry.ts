/** The single-file CLI's entry (scripts/bundle.mjs): the same command line as bin/l2m.mjs, without tsx. */
import { main } from "./main";

const [major] = process.versions.node.split(".").map(Number);
if (major === undefined || major < 20) {
  process.stderr.write(`l2m needs Node.js 20 or later (this is ${process.version}).\n`);
  process.exitCode = 2;
} else {
  process.exitCode = await main(process.argv.slice(2), {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env
  });
}
