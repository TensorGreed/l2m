---
title: "MCP roots explained: status, shapes and path checks"
sidebarTitle: "MCP roots explained"
description: "MCP roots in depth: Deprecated in 2026-07-28, roots/list shapes per revision, file:// URIs, the security rules, path checks in code and what replaces them."
level: advanced
about: mcp-roots
related: [mcp-roots, mcp-client, mcp-server, least-privilege, elicitation, sampling]
---

# MCP roots explained

<Term id="mcp-roots">Roots</Term> let an <Term id="mcp-client">MCP client</Term> tell a server which folders the user is working in, as a list of `file://` URIs. In the current specification, 2026-07-28, Roots is **Deprecated**: it still works and stays in the specification for at least twelve months, but new implementations should not adopt it, and the migration path is to "pass directories or files via tool parameters, resource URIs, or server configuration". The protocol has never enforced roots, and the 2026-07-28 page now says so outright: the protocol "does not enforce that servers stay within roots".

The [glossary entry](/glossary/mcp-roots) gives the short version. This guide covers the exact status, the message shapes in each revision, what each side must do, a runnable round trip with path checks, and what to build instead.

## The status in 2026-07-28

The 2026-07-28 changelog lists, under Deprecated, item 1: "Deprecate the Roots, Sampling, and Logging features" (SEP-2577). The Roots page opens with a warning: "New implementations **SHOULD NOT** adopt it; existing implementations **SHOULD** migrate to passing directories or files via tool parameters, resource URIs, or server configuration."

The deprecated features registry gives the dates: deprecated in `2026-07-28`, earliest removal the "First revision released on or after 2027-07-28". It adds that this date marks when a feature becomes *eligible* for removal, and "the actual removal is a Core Maintainer decision taken during release preparation and may happen later."

SEP-2577 gives three reasons for Roots. In its words:

- "**Low adoption**: Few clients implement roots support, and few servers rely on it."
- "**Vague semantics**: The specification describes roots as informational — servers are not required to respect them, which reduces their utility."
- "**Overlapping alternatives**: Working directory context can be provided through tool parameters, resource URIs, server configuration, or environment variables — all of which are more explicit."

Two other changes in the same revision reshape Roots even before any removal. Major change 5 removes `notifications/roots/list_changed`, and Major change 7 replaces server-initiated requests, "such as `roots/list`", with Multi Round-Trip Requests (MRTR). The TypeScript SDK follows the deprecation too: in `@modelcontextprotocol/server` 2.4.0, `listRoots()` is marked `@deprecated` and "Throws on a 2026-07-28-era request", pointing to `inputRequired` instead.

## What roots were meant to say

The wording changed in 2026-07-28. From 2024-11-05 to 2025-11-25 the Roots page was the same text, and its overview said: "Roots define the boundaries of where servers can operate within the filesystem, allowing them to understand which directories and files they have access to." The 2026-07-28 page replaces that with: "Roots inform servers about the directories and files the client considers relevant, so that servers can focus their operations accordingly. They are informational guidance rather than an access-control mechanism."

Think of a coding assistant or an editor. The user opens a project, the client knows which folder that is, and a filesystem or git server would like to know too. The page suggests a "workspace/project picker", possibly "combined with automatic workspace detection from version control systems or project files", and leaves the interface to the implementation.

Each root has two fields:

- `uri`: it "**MUST** be a `file://` URI in the current specification". The schema adds that this restriction "may be relaxed in future versions of the protocol to allow other URI schemes".
- `name`: optional, "for display purposes".

## Shapes, revision by revision

| | 2024-11-05 to 2025-11-25 | 2026-07-28 |
|---|---|---|
| Client declares support | `roots` in `initialize`, optionally `listChanged: true` | `roots: {}` in `_meta` `io.modelcontextprotocol/clientCapabilities`, on each request |
| Server asks | A JSON-RPC request `roots/list` with its own `id`, on the session | An entry in `inputRequests` of an `InputRequiredResult`, while answering `tools/call`, `resources/read` or `prompts/get` |
| Client answers | A JSON-RPC response `{ "roots": [...] }` to that `id` | `{ "roots": [...] }` in `inputResponses` on a retry of the original request, with a new `id` |
| Change notices | `notifications/roots/list_changed`, which a client with `listChanged` MUST send | Removed (Major change 5) |
| Client without support | SHOULD answer `-32601` (Method not found) | The server MUST NOT ask (MRTR server requirement 7) |
| Status | Not deprecated | Deprecated |

In 2025-11-25 the server sends its own request on the open session, and the client answers it:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "roots/list" }
```

```json
{ "jsonrpc": "2.0", "id": 1,
  "result": { "roots": [{ "uri": "file:///home/user/projects/myproject", "name": "My Project" }] } }
```

When the user opens another folder, a client that declared `listChanged` sends `notifications/roots/list_changed`, and the server asks again. The server can hold the list for the life of the session, which matches the guideline that servers SHOULD "Cache root information appropriately".

In 2026-07-28 there is no session to hold it. The server asks while it handles a call, inside its answer:

```json
{ "jsonrpc": "2.0", "id": 1,
  "result": { "resultType": "input_required",
    "inputRequests": { "roots": { "method": "roots/list" } } } }
```

The client sends `tools/call` again with a new id, the same arguments, `inputResponses: { "roots": { "roots": [...] } }` and the server's `requestState` if it sent one. Only the capability travels in `_meta`; the roots themselves come back only as the answer to a `roots/list` input request, and the Roots page describes no other way for them to reach a server. So a stateless server that needs roots on every call pays for an extra round trip on every call. If the list changes, the next answer simply carries the new list.

Errors change too. In 2025-11-25 a client without roots support SHOULD answer `-32601`, and internal errors `-32603`. In 2026-07-28 "the client does not need to replay the initial call with an error message as the server is not waiting for a response". A client that cannot or will not answer just does not retry, and a server "**MUST NOT** assume that clients will fulfill the `inputRequests` or retry the original request."

## What each side must do

The security rules are the same in every revision.

**Clients MUST:**

- "Only expose roots with appropriate permissions"
- "Validate all root URIs to prevent path traversal"
- "Implement proper access controls"
- "Monitor root accessibility"

**Servers SHOULD:**

- "Handle cases where roots become unavailable"
- "Respect root boundaries during operations"
- "Validate all paths against provided roots"

The implementation guidelines add that clients SHOULD "Prompt users for consent before exposing roots to servers" and validate that a root is accessible before exposing it, and that servers SHOULD "Check for roots capability before usage". (2025-11-25 also asked servers to "Handle root list changes gracefully"; 2026-07-28 drops that line with the notification.)

Note the asymmetry. Clients MUST protect what they expose. Servers only SHOULD respect the roots they receive. A server process can read whatever its operating system account can read, roots or not. So roots help an honest server avoid the wrong folder, such as a path a model made up, but they do not contain a server you do not trust. Containment comes from below the protocol: a container, a separate user account, read-only mounts. That is <Term id="least-privilege">least privilege</Term> applied to the server process.

"Validate all paths against provided roots" also needs care in code. Comparing strings is not enough. A path such as `src/../../secret.txt` and a symlink inside a root that points outside it both start with the right prefix and lead elsewhere. A server should resolve the requested path, including symlinks, and then check that the real path sits inside one of the real root paths.

## A round trip in code

The file below plays both sides of 2026-07-28 roots in plain JavaScript (Node.js 24, no packages, no network). It creates a scratch folder with a project, a file outside the project, and a symlink in the project that points to that file. The server's `count_todos` tool asks for roots, resolves the requested path with `realpathSync`, and refuses anything outside them. Without a `roots` capability it falls back to the folder its operator configured. Run it with `node roots.mjs`.

```js
// roots.mjs: 2026-07-28 roots, both sides in one file. No SDK, no network.
// The server's tool counts TODO lines in a file; it asks the client for roots
// and checks every path against them before it opens anything.
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// A scratch disk: one project the user opened, and a secret outside it.
const base = realpathSync(mkdtempSync(join(tmpdir(), 'roots-demo-')));
mkdirSync(join(base, 'project/src'), { recursive: true });
writeFileSync(join(base, 'project/src/app.js'), '// TODO: retry\nrun();\n// TODO: log\n');
writeFileSync(join(base, 'secret.txt'), 'TODO: rotate the key\n');
symlinkSync(join(base, 'secret.txt'), join(base, 'project/src/notes.txt')); // points outside the project
const show = (p) => relative(base, p) || '.';

// ---------- server side ----------
const CONFIG_DIR = join(base, 'project'); // what the operator configured: the fallback without roots

const inside = (path, dir) => {
  const r = relative(dir, path);
  return r === '' || (r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r));
};

function allowedDirs(params) {
  const caps = params._meta['io.modelcontextprotocol/clientCapabilities'];
  if (!caps.roots) return { dirs: [CONFIG_DIR] };            // MUST NOT ask a client that did not declare roots
  const answer = params.inputResponses?.roots;
  if (!answer) return { ask: { resultType: 'input_required', inputRequests: { roots: { method: 'roots/list' } } } };
  const dirs = [];
  for (const root of answer.roots ?? []) {
    if (!String(root.uri).startsWith('file://')) continue;     // roots MUST be file:// URIs
    try { dirs.push(realpathSync(fileURLToPath(root.uri))); } // a root that no longer exists is skipped
    catch { /* handle roots that became unavailable */ }
  }
  return { dirs };
}

function handleToolsCall(params) {
  const got = allowedDirs(params);
  if (got.ask) return got.ask;
  const fail = (text) => ({ resultType: 'complete', isError: true, content: [{ type: 'text', text }] });
  if (got.dirs.length === 0) return fail('No usable roots. Open a project folder first.');
  const asked = resolve(got.dirs[0], params.arguments.path);  // relative paths start at the first root
  let real;
  try { real = realpathSync(asked); } catch { return fail(`No such file: ${params.arguments.path}`); }
  const root = got.dirs.find((dir) => inside(real, dir));
  if (!root) return fail(`Refused: ${params.arguments.path} is outside the roots.`);
  const todos = readFileSync(real, 'utf8').split('\n').filter((line) => line.includes('TODO')).length;
  return { resultType: 'complete', content: [{ type: 'text', text: `${todos} TODO lines in ${show(real)}` }] };
}

// ---------- client side ----------
function rootsFor(folders) {
  // Clients MUST validate root URIs and only expose what the user chose.
  return folders.map((folder) => {
    const real = realpathSync(folder);                         // throws if it does not exist
    return { uri: pathToFileURL(real + sep).href, name: show(real) };
  });
}

let nextId = 1;
function callTool(path, { roots }) {
  const capabilities = roots ? { roots: {} } : {};
  const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                  'io.modelcontextprotocol/clientCapabilities': capabilities };
  let params = { name: 'count_todos', arguments: { path }, _meta };
  for (let round = 1; round <= 3; round++) {
    const result = handleToolsCall(structuredClone(params));
    console.log(`  id ${nextId++}: ${result.resultType}${result.inputRequests ? ' (asks for roots/list)' : ''}`);
    if (result.resultType === 'complete') return result.content[0].text;
    const inputResponses = {};
    for (const [key, req] of Object.entries(result.inputRequests)) {
      if (req.method === 'roots/list') inputResponses[key] = { roots };
    }
    params = { ...params, inputResponses };                     // a retry: same arguments, new id
  }
  return 'stopped: too many rounds';
}

const myRoots = rootsFor([join(base, 'project')]);
console.log('client exposes', myRoots.map((r) => r.name));
console.log('1.', callTool('src/app.js', { roots: myRoots }));
console.log('2.', callTool('../secret.txt', { roots: myRoots }));
console.log('3.', callTool('src/notes.txt', { roots: myRoots }));
console.log('4.', callTool('src/app.js', { roots: undefined }));
console.log('5.', callTool('src/app.js', { roots: [{ uri: pathToFileURL(join(base, 'gone')).href }] }));
rmSync(base, { recursive: true, force: true });
```

It prints:

```text
client exposes [ 'project' ]
  id 1: input_required (asks for roots/list)
  id 2: complete
1. 2 TODO lines in project/src/app.js
  id 3: input_required (asks for roots/list)
  id 4: complete
2. Refused: ../secret.txt is outside the roots.
  id 5: input_required (asks for roots/list)
  id 6: complete
3. Refused: src/notes.txt is outside the roots.
  id 7: complete
4. 2 TODO lines in project/src/app.js
  id 8: input_required (asks for roots/list)
  id 9: complete
5. No usable roots. Open a project folder first.
```

What to notice:

- **Every call asks again.** Calls 1, 2, 3 and 5 each take two requests, because in 2026-07-28 "no state should be inferred from previous requests", so the server cannot reuse an earlier answer.
- **`..` does not get out.** Call 2 resolves to a file next to the project, and the check on the resolved path refuses it.
- **Neither does a symlink.** In call 3, `src/notes.txt` sits inside the root, so a string prefix check would pass it. `realpathSync` follows the link to `secret.txt`, which is outside.
- **No capability, no question.** Call 4 declares nothing, so the server does not send `roots/list` and uses its configured folder: the migration path in miniature.
- **Gone roots are handled.** In call 5 the only root no longer exists, so the server answers with a tool error the model can act on.

The refusals are tool execution errors (`isError: true`), not protocol errors, so a model can read them and correct its next call. [Tools, resources and prompts](/learn/mcp/tools-resources-prompts#two-kinds-of-errors) explains the difference.

## What to use instead

The migration path names three replacements.

- **Tool parameters.** Give the tool a `path`, `repo_path` or `workspace` argument and describe it in the input schema. The model, or the workflow, passes the folder on each call. The server still checks it, against its own configured folders.
- **Resource URIs.** Expose files as <Term id="mcp-resource">resources</Term> with a URI template, so the host application decides what to read. [Tools, resources and prompts](/learn/mcp/tools-resources-prompts) covers when that fits.
- **Server configuration.** Start the server with the folders it may use, on the command line or in its config. The reference [filesystem server](/learn/mcp-servers/filesystem-mcp-server) works this way. Its README for `@modelcontextprotocol/server-filesystem` 2.5.0 (read 23 December 2026) still accepts roots from 2025-era clients over stdio, optionally narrowed with `--confine-roots`, and says that for a 2026-07-28 client "the command-line directories are the whole allow-list".

For a client, the change is smaller than it looks. Keep answering `roots/list` from servers you already support during the deprecation window, under the rules above. Do not add roots to a new client.

## In L2M

L2M does not declare the `roots` capability, in either protocol era. On a 2025-11-25 connection a `roots/list` request gets `-32601`, and on 2026-07-28 a request for roots in an `input_required` result ends the call with an error ([MCP 2026-07-28 support](/product/mcp-2026-07-28)). Pass the folder a tool should use as an argument or in the server's command line. To limit which host folders a local server can see at all, an admin can run it in a [sandboxed container](/product/mcp-server-registry#sandboxed-stdio-servers), with folders mounted only from under `MCP_SANDBOX_ALLOWED_MOUNT_ROOTS`.

## Further reading

- [MCP specification 2026-07-28: Roots](https://modelcontextprotocol.io/specification/2026-07-28/client/roots) (modelcontextprotocol.io)
- [MCP specification 2026-07-28: Multi Round-Trip Requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr) (modelcontextprotocol.io)
- [MCP specification 2026-07-28: Key changes](https://modelcontextprotocol.io/specification/2026-07-28/changelog) and [Deprecated features](https://modelcontextprotocol.io/specification/2026-07-28/deprecated) (modelcontextprotocol.io)
- [MCP specification 2025-11-25: Roots](https://modelcontextprotocol.io/specification/2025-11-25/client/roots) (modelcontextprotocol.io)
- [SEP-2577: Deprecate Roots, Sampling, and Logging](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/2577-deprecate-roots-sampling-and-logging.md) (github.com)
- [Filesystem server README](https://github.com/modelcontextprotocol/servers/blob/main/src/filesystem/README.md) (github.com)
- Related guides: [MCP sampling explained](/learn/mcp/mcp-sampling-explained), [MCP elicitation explained](/learn/mcp/mcp-elicitation-explained), [MCP lifecycle and capabilities](/learn/mcp/mcp-lifecycle-and-capabilities), [Least privilege for agents](/learn/security/least-privilege-for-agents)
