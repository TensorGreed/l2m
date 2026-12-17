// A stand-in for a user's agent in the CLI tests: it reads its task from stdin, calls the tools named in
// FAKE_AGENT_TOOLS (comma-separated) through the MCP gateway at L2M_MCP_URL with the run token, and prints its answer
// as JSON. FAKE_AGENT_EXIT sets its exit code; FAKE_AGENT_SLEEP_MS makes it hang.
import fs from "node:fs";

let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
const input = stdin ? JSON.parse(stdin) : null;
const fromFile = JSON.parse(fs.readFileSync(process.env.L2M_RUN_INPUT_FILE, "utf8"));
if (process.env.FAKE_AGENT_SLEEP_MS) await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_AGENT_SLEEP_MS)));
const tools = (process.env.FAKE_AGENT_TOOLS ?? "").split(",").filter(Boolean);
const results = [];
for (const [index, name] of tools.entries()) {
  const response = await fetch(process.env.L2M_MCP_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.L2M_MCP_TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: index + 1, method: "tools/call", params: { name, arguments: { input } } })
  });
  results.push(await response.json());
}
process.stderr.write(`fake agent ran ${tools.length} tools\n`);
process.stdout.write(
  `${JSON.stringify({
    answer: "done",
    input,
    sameInputFile: JSON.stringify(fromFile) === JSON.stringify(input),
    runId: process.env.L2M_RUN_ID,
    sawApiKey: Boolean(process.env.L2M_API_KEY),
    results: results.length
  })}\n`
);
process.exit(Number(process.env.FAKE_AGENT_EXIT ?? 0));
