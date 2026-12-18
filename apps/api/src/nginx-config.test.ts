/**
 * Every shipped nginx config that proxies to the API must overwrite X-Forwarded-For, or a client-written value
 * passes through and TRUST_PROXY would take it as the client address.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";

const root = path.resolve(import.meta.dirname, "../../..");
const configs = ["ops/nginx/ai-orchestrator.conf", "apps/web/nginx.conf", "ops/loadtest/nginx.conf"];

function block(text: string, open: number): string {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1;
    else if (text[index] === "}" && (depth -= 1) === 0) return text.slice(open + 1, index);
  }
  return text.slice(open + 1);
}

function forwarded(_text: string): RegExp {
  return /proxy_set_header\s+X-Forwarded-For\s+\$proxy_add_x_forwarded_for\s*;/i;
}

describe("shipped nginx configs", () => {
  for (const file of configs) {
    it(`${file} sets X-Forwarded-For in every proxy_pass location`, () => {
      const text = fs.readFileSync(path.join(root, file), "utf8").replace(/#.*$/gm, "");
      const servers = [...text.matchAll(/\bserver\s*\{/g)].map((match) => block(text, match.index! + match[0].length - 1));
      expect(servers.length).toBeGreaterThan(0);
      let proxied = 0;
      for (const server of servers) {
        const locations = [...server.matchAll(/\blocation\s+[^{]*\{/g)];
        const bodies = locations.map((match) => block(server, match.index! + match[0].length - 1));
        let outside = server;
        for (const body of bodies) outside = outside.replace(body, "");
        const inherited = forwarded(outside).test(outside);
        for (const body of bodies) {
          if (!/\bproxy_pass\b/.test(body)) continue;
          proxied += 1;
          const own = /proxy_set_header/.test(body);
          expect(own ? forwarded(body).test(body) : inherited, body.trim().slice(0, 60)).toBe(true);
        }
      }
      expect(proxied).toBeGreaterThan(0);
    });
  }
});

// A run answers when it ends, up to WORKFLOW_EXECUTION_TIMEOUT_MS (300 s by default): nginx's 60 s default read timeout
// would cut it off with an HTML 504 first.
describe("shipped nginx configs wait for a whole run", () => {
  function location(file: string, route: string): string {
    const text = fs.readFileSync(path.join(root, file), "utf8").replace(/#.*$/gm, "");
    const match = new RegExp(`\\blocation\\s+${route.replace(/[/]/g, "\\/")}\\s*\\{`).exec(text);
    expect(match, `${file} ${route}`).not.toBeNull();
    return block(text, match!.index + match![0].length - 1);
  }

  function seconds(body: string): number {
    const match = /proxy_read_timeout\s+(\d+)s\s*;/.exec(body);
    return match ? Number(match[1]) : 60;
  }

  const routes: Array<[string, string]> = [
    ["apps/web/nginx.conf", "/api/"],
    ["apps/web/nginx.conf", "/webhook/"],
    ["apps/web/nginx.conf", "/webhook-test/"],
    ["ops/nginx/ai-orchestrator.conf", "/api/"],
    ["ops/nginx/ai-orchestrator.conf", "/webhook/"],
    ["ops/nginx/ai-orchestrator.conf", "/webhook-test/"],
    ["ops/nginx/ai-orchestrator.conf", "/api/webhooks/"],
    ["ops/loadtest/nginx.conf", "/"]
  ];
  for (const [file, route] of routes) {
    it(`${file} ${route} waits longer than the default execution timeout, unbuffered`, () => {
      const body = location(file, route);
      expect(seconds(body)).toBeGreaterThan(300);
      expect(body).toMatch(/proxy_buffering\s+off\s*;/);
      expect(body).toMatch(/proxy_http_version\s+1\.1\s*;/);
      expect(body).toMatch(/proxy_set_header\s+Connection\s+""\s*;/);
    });
  }

  it("the studio answers its own 502 and 504 in JSON, not nginx's HTML page", () => {
    const text = fs.readFileSync(path.join(root, "apps/web/nginx.conf"), "utf8").replace(/#.*$/gm, "");
    const server = block(text, text.search(/\bserver\s*\{/) + text.match(/\bserver\s*\{/)![0].length - 1);
    for (const [status, name] of [["502", "@l2m_api_unreachable"], ["504", "@l2m_api_timeout"]] as const) {
      expect(server).toMatch(new RegExp(`error_page\\s+${status}\\s+${name}\\s*;`));
      const body = location("apps/web/nginx.conf", name);
      expect(body).toMatch(/default_type\s+application\/json\s*;/);
      const answer = new RegExp(`return\\s+${status}\\s+'([^']+)'\\s*;`).exec(body);
      expect(answer, name).not.toBeNull();
      const parsed = JSON.parse(answer![1]) as { error: string; code: string };
      expect(parsed.error.length).toBeGreaterThan(0);
      expect(parsed.code).toMatch(/^api_/);
    }
    // No location intercepts the API's own errors: a 502 or 504 the API sends passes through.
    expect(text).not.toMatch(/proxy_intercept_errors\s+on/);
  });

  it("the Helm chart's ingress waits longer than the execution timeout by default", () => {
    const values = parseDocument(fs.readFileSync(path.join(root, "ops/helm/l2m/values.yaml"), "utf8")).toJS() as {
      ingress: { annotations: Record<string, string> };
    };
    const annotations = values.ingress.annotations;
    expect(Number(annotations["nginx.ingress.kubernetes.io/proxy-read-timeout"])).toBeGreaterThan(300);
    expect(Number(annotations["nginx.ingress.kubernetes.io/proxy-send-timeout"])).toBeGreaterThan(300);
    expect(annotations["nginx.ingress.kubernetes.io/proxy-buffering"]).toBe("off");
  });
});

// The single-file CLI (GET /cli/l2m.mjs) is downloaded through whatever sits in front of the API: every shipped
// front sends /cli/ to the API, not to the studio's index.html.
describe("shipped fronts forward the CLI download to the API", () => {
  it("in the nginx configs, the dev server, the Helm ingress and the App Platform router", () => {
    expect(fs.readFileSync(path.join(root, "apps/web/nginx.conf"), "utf8")).toMatch(/location \/cli\/ \{\n {4}proxy_pass http:\/\/l2m_api;/);
    // Each /cli/ location sets the client address itself, like the file's API locations.
    const cliBlock = (file: string) => {
      const text = fs.readFileSync(path.join(root, file), "utf8");
      const start = text.indexOf("location /cli/ {");
      expect(start, file).toBeGreaterThan(-1);
      return text.slice(start, text.indexOf("}", start));
    };
    for (const file of ["apps/web/nginx.conf", "ops/nginx/ai-orchestrator.conf"]) {
      const body = cliBlock(file);
      for (const header of ["Host", "X-Real-IP", "X-Forwarded-For", "X-Forwarded-Proto"]) expect(body, `${file} ${header}`).toMatch(new RegExp(`proxy_set_header\\s+${header}\\s`));
    }
    expect(cliBlock("ops/nginx/ai-orchestrator.conf")).toMatch(/proxy_pass\s+http:\/\/ao_api;/);
    expect(fs.readFileSync(path.join(root, "apps/web/vite.config.ts"), "utf8")).toContain('"/cli/": {');
    const helm = parseDocument(fs.readFileSync(path.join(root, "ops/helm/l2m/values.yaml"), "utf8")).toJS() as {
      ingress: { hosts: Array<{ paths: Array<{ path: string; service: string }> }> };
    };
    expect(helm.ingress.hosts[0]!.paths).toContainEqual(expect.objectContaining({ path: "/cli", service: "api" }));
    const { spec: app } = parseDocument(fs.readFileSync(path.join(root, ".do/deploy.template.yaml"), "utf8")).toJS() as {
      spec: { ingress: { rules: Array<{ match: { path: { prefix: string } }; component: { name: string } }> } };
    };
    expect(app.ingress.rules.find((rule) => rule.match.path.prefix === "/cli/")?.component.name).toBe("api");
  });
});

// The web image's start script (apps/web/nginx-api-upstream.sh): L2M_API_UPSTREAM points the studio's proxy at another
// API address; without it the shipped config (api:4000) is left as it is.
describe("web image API upstream (L2M_API_UPSTREAM)", () => {
  const script = path.join(root, "apps/web/nginx-api-upstream.sh");
  const shipped = fs.readFileSync(path.join(root, "apps/web/nginx.conf"), "utf8");

  function run(upstream: string | undefined, resolv = "nameserver 10.0.0.2\n"): { status: number | null; stderr: string; conf: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "l2m-upstream-"));
    try {
      const conf = path.join(dir, "default.conf");
      const resolvConf = path.join(dir, "resolv.conf");
      fs.writeFileSync(conf, shipped);
      fs.writeFileSync(resolvConf, resolv);
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, L2M_API_UPSTREAM_CONF: conf, L2M_API_UPSTREAM_RESOLV_CONF: resolvConf };
      if (upstream !== undefined) env.L2M_API_UPSTREAM = upstream;
      const result = spawnSync("sh", [script], { env, encoding: "utf8" });
      return { status: result.status, stderr: result.stderr, conf: fs.readFileSync(conf, "utf8") };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("ships api:4000 and proxies every API route through the l2m_api upstream", () => {
    expect(shipped).toMatch(/upstream l2m_api \{\n {2}server api:4000;\n\}/);
    const proxied = [...shipped.matchAll(/proxy_pass\s+([^;]+);/g)].map((match) => match[1]);
    expect(proxied.length).toBe(9);
    expect(new Set(proxied)).toEqual(new Set(["http://l2m_api"]));
    for (const route of ["/api/", "/webhook/", "/webhook-test/", "/mcp/", "/v1/", "/a2a/", "/cli/", "/health", "^~ /.well-known/oauth-protected-resource/"]) {
      expect(shipped).toContain(`location ${route} {`);
    }
  });

  it("leaves the config untouched when unset or empty", () => {
    for (const value of [undefined, ""]) {
      const result = run(value);
      expect(result.status).toBe(0);
      expect(result.conf).toBe(shipped);
    }
  });

  it("points the upstream at host:port and looks the name up again through resolv.conf", () => {
    const result = run("l2m-api-x1y2:4000", "search example.internal\nnameserver 10.0.0.2\nnameserver fd00::53\n");
    expect(result.status).toBe(0);
    expect(result.conf).toContain(
      "upstream l2m_api {\n  zone l2m_api 64k;\n  resolver 10.0.0.2 [fd00::53] valid=10s;\n  server l2m-api-x1y2:4000 resolve;\n}\n# l2m-api-upstream:end"
    );
    expect(result.conf).not.toContain("server api:4000;");
    // Everything outside the block is unchanged.
    expect(result.conf.replace(/# l2m-api-upstream:begin[\s\S]*# l2m-api-upstream:end/, "")).toBe(
      shipped.replace(/# l2m-api-upstream:begin[\s\S]*# l2m-api-upstream:end/, "")
    );
  });

  it("uses a static server for an IPv4 address or when there is no DNS server", () => {
    expect(run("10.1.2.3:4000").conf).toContain("upstream l2m_api {\n  server 10.1.2.3:4000;\n}");
    expect(run("backend:8080", "").conf).toContain("upstream l2m_api {\n  server backend:8080;\n}");
  });

  it("refuses a value that is not host:port", () => {
    for (const value of ["api", "api:4000; evil", "http://api:4000", "api:0", "api:70000", "-api:4000", "api:4000\nserver x:1"]) {
      const result = run(value);
      expect(result.status, value).toBe(1);
      expect(result.stderr).toContain("L2M web:");
      expect(result.conf).toBe(shipped);
    }
  });
});

// v83 — the RFC 9728 path form of the MCP gateway's protected resource metadata must reach the API, not the studio.
describe("shipped proxies route protected resource metadata to the API", () => {
  for (const file of ["ops/nginx/ai-orchestrator.conf", "apps/web/nginx.conf"]) {
    it(`${file} proxies /.well-known/oauth-protected-resource/`, () => {
      const text = fs.readFileSync(path.join(root, file), "utf8").replace(/#.*$/gm, "");
      const match = /\blocation\s+\^~\s+\/\.well-known\/oauth-protected-resource\/\s*\{([^}]*)\}/.exec(text);
      expect(match, file).not.toBeNull();
      expect(match![1]).toMatch(/proxy_pass\s+http:\/\/(ao_api|l2m_api)\s*;/);
    });
  }

  it("the Helm ingress sends the path to the API service", () => {
    const values = parseDocument(fs.readFileSync(path.join(root, "ops/helm/l2m/values.yaml"), "utf8")).toJS() as {
      ingress: { hosts: Array<{ paths: Array<{ path: string; service: string }> }> };
    };
    const paths = values.ingress.hosts.flatMap((host) => host.paths);
    expect(paths).toContainEqual(expect.objectContaining({ path: "/.well-known/oauth-protected-resource", service: "api" }));
  });
});
