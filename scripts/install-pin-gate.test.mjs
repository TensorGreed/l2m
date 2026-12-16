// Run with: node --test scripts/install-pin-gate.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { decide, imageStatus, installPin, quickstartImages, run, ungatedImages } from "./install-pin-gate.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const noSleep = async () => {};

/** A fake GHCR: tags[repo] lists the tags it has; a function value answers the manifest request itself. */
function fakeRegistry(tags) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    const parsed = new URL(url);
    if (parsed.pathname === "/token") return new Response(JSON.stringify({ token: "anon" }), { status: 200 });
    const match = parsed.pathname.match(/^\/v2\/(.+)\/manifests\/(.+)$/);
    assert.ok(match, `unexpected request ${url}`);
    assert.equal(init.headers?.Authorization, "Bearer anon");
    const entry = tags[match[1]];
    if (typeof entry === "function") return entry();
    return new Response(null, { status: entry?.includes(decodeURIComponent(match[2])) ? 200 : 404 });
  };
  return { fetchImpl, calls };
}

const installer = (version) => `#!/bin/sh\nmain() {\n  umask 077\n  default_version=${version}\n}\nmain "$@"\n`;
const compose = [
  "services:",
  "  api:",
  "    image: ghcr.io/tensorgreed/l2m:${L2M_VERSION:-v0.2.0}",
  "  web:",
  "    image: ghcr.io/tensorgreed/l2m-web:${L2M_VERSION:-v0.2.0}",
  "  db:",
  "    image: postgres:17",
  ""
].join("\n");

/** A site folder with install.sh at <version>, an optional previous site, and the compose file. */
function fixture({ version = "v0.2.0", previousVersion } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "install-pin-gate-"));
  const site = join(dir, "site");
  mkdirSync(site);
  writeFileSync(join(site, "install.sh"), installer(version));
  let previous;
  if (previousVersion) {
    previous = join(dir, "previous");
    mkdirSync(previous);
    writeFileSync(join(previous, "install.sh"), installer(previousVersion));
  }
  writeFileSync(join(dir, "compose.yml"), compose);
  return { site, previous, compose: join(dir, "compose.yml") };
}

test("installPin reads the default_version line", () => {
  assert.equal(installPin(installer("v0.1.5")), "v0.1.5");
  assert.equal(installPin(installer("v1.2.3-rc.1")), "v1.2.3-rc.1");
  assert.equal(installPin("version=${L2M_VERSION:-}\n"), undefined);
  assert.equal(installPin("default_version=latest\n"), undefined);
});

test("installPin reads the repository's install.sh, at the version the release tests require", () => {
  const release = `v${JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version}`;
  assert.equal(installPin(readFileSync(join(repoRoot, "docs/install.sh"), "utf8")), release);
});

test("quickstartImages lists the GHCR images that follow L2M_VERSION", () => {
  assert.deepEqual(quickstartImages(compose), ["tensorgreed/l2m", "tensorgreed/l2m-web"]);
  assert.deepEqual(quickstartImages(readFileSync(join(repoRoot, "docker-compose.quickstart.yml"), "utf8")), [
    "tensorgreed/l2m",
    "tensorgreed/l2m-web"
  ]);
});

test("imageStatus: 200 is present, 404 is missing without a retry", async () => {
  const { fetchImpl, calls } = fakeRegistry({ "tensorgreed/l2m": ["v0.1.5"] });
  assert.deepEqual(await imageStatus("tensorgreed/l2m", "v0.1.5", { fetchImpl, sleep: noSleep }), { status: "present" });
  assert.deepEqual(await imageStatus("tensorgreed/l2m", "v0.2.0", { fetchImpl, sleep: noSleep }), { status: "missing" });
  const head = calls.filter((call) => call.method === "HEAD");
  assert.equal(head.length, 2);
  assert.match(head[0].url, /^https:\/\/ghcr\.io\/v2\/tensorgreed\/l2m\/manifests\/v0\.1\.5$/);
});

test("imageStatus retries other answers and errors, then gives unknown", async () => {
  let tries = 0;
  const { fetchImpl } = fakeRegistry({
    "tensorgreed/l2m": () => {
      tries += 1;
      return new Response(null, { status: 503 });
    }
  });
  const result = await imageStatus("tensorgreed/l2m", "v0.1.5", { fetchImpl, sleep: noSleep, attempts: 3 });
  assert.equal(result.status, "unknown");
  assert.match(result.reason, /503/);
  assert.equal(tries, 3);

  const throwing = async () => {
    throw new Error("network down");
  };
  assert.deepEqual(await imageStatus("tensorgreed/l2m", "v0.1.5", { fetchImpl: throwing, sleep: noSleep, attempts: 2 }), {
    status: "unknown",
    reason: "network down"
  });
});

test("imageStatus recovers when a retry succeeds", async () => {
  let tries = 0;
  const { fetchImpl } = fakeRegistry({
    "tensorgreed/l2m": () => new Response(null, { status: (tries += 1) === 1 ? 502 : 200 })
  });
  assert.deepEqual(await imageStatus("tensorgreed/l2m", "v0.1.5", { fetchImpl, sleep: noSleep }), { status: "present" });
});

test("decide keeps the new pin only when every image is present", () => {
  const present = [{ repo: "a", status: "present" }, { repo: "b", status: "present" }];
  const oneMissing = [{ repo: "a", status: "present" }, { repo: "b", status: "missing" }];
  assert.equal(decide({ pin: "v2", statuses: present, previousPin: "v1" }).action, "new");
  assert.equal(decide({ pin: "v2", statuses: present }).action, "new");
  assert.equal(decide({ pin: "v2", statuses: oneMissing, previousPin: "v1" }).action, "previous");
  assert.equal(decide({ pin: "v2", statuses: oneMissing }).action, "fail");
  assert.match(decide({ pin: "v2", statuses: oneMissing }).why, /ghcr\.io\/b:v2 is missing/);
});

test("run leaves install.sh alone when the images are published (an ordinary docs push)", async () => {
  const paths = fixture({ version: "v0.2.0", previousVersion: "v0.1.5" });
  const { fetchImpl } = fakeRegistry({ "tensorgreed/l2m": ["v0.2.0"], "tensorgreed/l2m-web": ["v0.2.0"] });
  const lines = [];
  assert.equal(await run({ ...paths, fetchImpl, sleep: noSleep, log: (line) => lines.push(line) }), 0);
  assert.equal(installPin(readFileSync(join(paths.site, "install.sh"), "utf8")), "v0.2.0");
  assert.match(lines.join("\n"), /images are published/);
});

test("run keeps the install.sh deployed last when an image is not published yet", async () => {
  const paths = fixture({ version: "v0.2.0", previousVersion: "v0.1.5" });
  const { fetchImpl } = fakeRegistry({ "tensorgreed/l2m": ["v0.1.5", "v0.2.0"], "tensorgreed/l2m-web": ["v0.1.5"] });
  const lines = [];
  assert.equal(await run({ ...paths, fetchImpl, sleep: noSleep, log: (line) => lines.push(line) }), 0);
  assert.equal(readFileSync(join(paths.site, "install.sh"), "utf8"), installer("v0.1.5"));
  assert.match(lines.join("\n"), /::warning title=install\.sh kept at v0\.1\.5::.*l2m-web:v0\.2\.0 is missing/);
});

test("run keeps the install.sh deployed last when GHCR cannot be asked", async () => {
  const paths = fixture({ version: "v0.2.0", previousVersion: "v0.1.5" });
  const fetchImpl = async () => {
    throw new Error("network down");
  };
  assert.equal(await run({ ...paths, fetchImpl, sleep: noSleep, log: () => {} }), 0);
  assert.equal(installPin(readFileSync(join(paths.site, "install.sh"), "utf8")), "v0.1.5");
});

test("run fails, so nothing deploys, when the images are missing and nothing was deployed before", async () => {
  const paths = fixture({ version: "v0.2.0" });
  const { fetchImpl } = fakeRegistry({});
  const lines = [];
  assert.equal(await run({ ...paths, fetchImpl, sleep: noSleep, log: (line) => lines.push(line) }), 1);
  assert.match(lines.join("\n"), /::error title=install\.sh gate::.*no install\.sh deployed last/);
});

test("run fails on a site without an install.sh pin", async () => {
  const paths = fixture();
  writeFileSync(join(paths.site, "install.sh"), "#!/bin/sh\necho hi\n");
  const { fetchImpl } = fakeRegistry({});
  assert.equal(await run({ ...paths, fetchImpl, sleep: noSleep, log: () => {} }), 1);
});

test("ungatedImages finds ghcr.io images the gate could not check", () => {
  assert.deepEqual(ungatedImages(compose), []);
  assert.deepEqual(ungatedImages(readFileSync(join(repoRoot, "docker-compose.quickstart.yml"), "utf8")), []);
  const pinned = `${compose}  ner:\n    image: ghcr.io/tensorgreed/l2m-ner:v0.2.0\n`;
  assert.deepEqual(ungatedImages(pinned), ["ghcr.io/tensorgreed/l2m-ner:v0.2.0"]);
  assert.deepEqual(quickstartImages(pinned), ["tensorgreed/l2m", "tensorgreed/l2m-web"]);
});

test("run fails when the compose file has a ghcr.io image the gate cannot check", async () => {
  const paths = fixture({ previousVersion: "v0.1.5" });
  writeFileSync(paths.compose, `${compose}  ner:\n    image: ghcr.io/tensorgreed/l2m-ner:latest\n`);
  const lines = [];
  assert.equal(await run({ ...paths, fetchImpl: fakeRegistry({}).fetchImpl, sleep: noSleep, log: (line) => lines.push(line) }), 1);
  assert.match(lines.join("\n"), /l2m-ner:latest/);
});

test("imageStatus treats 401 and 429 as unknown, not missing", async () => {
  for (const status of [401, 429]) {
    const { fetchImpl } = fakeRegistry({ "tensorgreed/l2m": () => new Response(null, { status }) });
    const result = await imageStatus("tensorgreed/l2m", "v0.1.5", { fetchImpl, sleep: noSleep, attempts: 2 });
    assert.equal(result.status, "unknown");
    assert.match(result.reason, new RegExp(String(status)));
  }
});

test("imageStatus gives unknown when the token answer is not JSON or has no token", async () => {
  const notJson = async () => new Response("<html>", { status: 200 });
  assert.equal((await imageStatus("tensorgreed/l2m", "v0.1.5", { fetchImpl: notJson, sleep: noSleep, attempts: 1 })).status, "unknown");
  const noToken = async () => new Response("{}", { status: 200 });
  assert.deepEqual(await imageStatus("tensorgreed/l2m", "v0.1.5", { fetchImpl: noToken, sleep: noSleep, attempts: 1 }), {
    status: "unknown",
    reason: "token request gave no token"
  });
});

test("run fails when the install.sh deployed last has no pin to keep", async () => {
  const paths = fixture({ previousVersion: "v0.1.5" });
  writeFileSync(join(paths.previous, "install.sh"), "#!/bin/sh\n");
  assert.equal(await run({ ...paths, fetchImpl: fakeRegistry({}).fetchImpl, sleep: noSleep, log: () => {} }), 1);
  assert.equal(installPin(readFileSync(join(paths.site, "install.sh"), "utf8")), "v0.2.0");
});

test("a dry run reports, changes nothing and exits 0", async () => {
  for (const previousVersion of ["v0.1.5", undefined]) {
    const paths = fixture({ previousVersion });
    const lines = [];
    assert.equal(await run({ ...paths, dryRun: true, fetchImpl: fakeRegistry({}).fetchImpl, sleep: noSleep, log: (line) => lines.push(line) }), 0);
    assert.equal(installPin(readFileSync(join(paths.site, "install.sh"), "utf8")), "v0.2.0");
    assert.match(lines.join("\n"), previousVersion ? /would keep the install\.sh deployed last \(v0\.1\.5\)/ : /would stop/);
  }
});

test("the CLI rejects unknown arguments and options without a value", () => {
  const script = join(repoRoot, "scripts/install-pin-gate.mjs");
  const unknown = spawnSync(process.execPath, [script, "--sites", "x"], { encoding: "utf8" });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stdout, /Unknown argument --sites/);
  const empty = spawnSync(process.execPath, [script, "--site", "--dry-run"], { encoding: "utf8" });
  assert.equal(empty.status, 1);
  assert.match(empty.stdout, /--site needs a value/);
  const missing = spawnSync(process.execPath, [script, "--site", join(tmpdir(), "no-such-site-dir"), "--dry-run"], { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /install\.sh is missing/);
});
