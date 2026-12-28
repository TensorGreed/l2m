// The Learn section's tracks: the order a reader goes through the guides in. One place drives the
// Learn sidebar, the track cards on /learn/, each track's index, each guide's header, its
// "next in this track" link and the TechArticle JSON-LD. Imports nothing from Node, so the theme
// can use it too.
//
// A guide lives at docs/learn/<track id>/<slug>.md and is listed below in reading order. The lists
// already hold the planned guides: a guide that is not written yet is skipped everywhere (no link,
// no card), so writing the file is all it takes to publish it in its place. A guide file that is
// in no list still builds, but the build warns. Published slugs are never renamed (GitHub Pages
// cannot redirect), so pick the slug once.

export type Level = "beginner" | "intermediate" | "advanced";

export const LEVEL_LABELS: Record<Level, string> = {
  beginner: "Beginner",
  intermediate: "Intermediate",
  advanced: "Advanced"
};

export interface Track {
  /** Folder under learn/ and the anchor on /learn/ (`#track-<id>`). */
  id: string;
  title: string;
  /** Short label for breadcrumbs and the sidebar. */
  shortTitle: string;
  /** One plain sentence for the track card. */
  summary: string;
  level: Level;
  /** Guide slugs in learn/<id>/, in reading order. */
  pages: string[];
  /** Where a reader goes after the last guide: another track's id, or a docs path (a guide in another track, or any page). */
  next: string;
}

export const TRACKS: Track[] = [
  {
    id: "mcp",
    title: "MCP fundamentals",
    shortTitle: "MCP fundamentals",
    summary: "What MCP is, its host, client and server roles, tools, resources and prompts, the transports, OAuth for remote servers, and tool annotations.",
    level: "beginner",
    pages: ["what-is-mcp", "hosts-clients-servers", "mcp-lifecycle-and-capabilities", "tools-resources-prompts", "mcp-structured-tool-output", "mcp-sampling-explained", "mcp-elicitation-explained", "mcp-roots-explained", "transports", "migrate-mcp-sse-to-streamable-http", "authorization", "tool-annotations", "mcp-vs-function-calling", "mcp-vs-rest-api", "mcp-vs-a2a", "mcp-interview-questions", "mcp-quiz"],
    next: "/learn/security/mcp-security-risks"
  },
  {
    id: "agents",
    title: "How AI agents work",
    shortTitle: "AI agents",
    summary: "The tool-calling loop in code, when a fixed workflow beats an agent, supervisor, worker and remote agents, memory, tool design and human approval.",
    level: "beginner",
    pages: ["what-is-an-ai-agent", "agent-loop-in-code", "workflows-vs-agents", "supervisor-and-workers", "remote-agents-over-a2a", "agent-memory", "too-many-tools", "designing-tools-for-agents", "human-in-the-loop", "agent-vs-chatbot", "agentic-ai-vs-generative-ai", "rag-vs-fine-tuning", "rag-vs-long-context", "ai-agent-interview-questions"],
    next: "patterns"
  },
  {
    id: "patterns",
    title: "AI orchestration patterns",
    shortTitle: "Orchestration patterns",
    summary: "How to arrange model calls, tools and people: chaining, routing, parallel steps, orchestrator and workers, review loops and retries.",
    level: "beginner",
    pages: ["what-is-ai-orchestration", "prompt-chaining", "llm-routing", "parallel-llm-calls", "orchestrator-workers-pattern", "evaluator-optimizer-loop", "map-reduce-over-documents", "rag-vs-agentic-rag", "single-agent-vs-multi-agent", "retries-and-timeouts-for-llm-calls"],
    next: "effective-ai"
  },
  {
    id: "effective-ai",
    title: "Using AI models well",
    shortTitle: "Using AI well",
    summary: "Prompting, context, sampling settings, structured output, model choice and cost: the habits that make model calls reliable.",
    level: "beginner",
    pages: ["what-is-a-token", "context-window-vs-max-output-tokens", "system-prompt-vs-user-prompt", "prompt-engineering-vs-context-engineering", "zero-shot-vs-few-shot-prompting", "chain-of-thought-prompting", "reasoning-models-vs-standard-models", "small-vs-large-language-models", "choosing-an-llm", "temperature-vs-top-p", "json-mode-vs-structured-outputs", "reduce-llm-hallucinations", "how-prompt-caching-works", "estimate-llm-cost"],
    next: "security"
  },
  {
    id: "security",
    title: "Agent security",
    shortTitle: "Agent security",
    summary: "Prompt injection, the OWASP Top 10 for LLM apps, the lethal trifecta, MCP risks, least privilege, and keeping personal data out of prompts.",
    level: "intermediate",
    pages: ["prompt-injection", "prompt-injection-vs-jailbreak", "owasp-llm-top-10", "lethal-trifecta", "mcp-security-risks", "least-privilege-for-agents", "sensitive-data-in-prompts", "oauth-vs-api-keys-for-mcp", "input-output-checks-vs-tool-policies"],
    next: "testing"
  },
  {
    id: "testing",
    title: "Testing and shipping agents",
    shortTitle: "Testing agents",
    summary: "Evals, regression tests built from recorded runs, testing MCP tool calls, and release gates that ship only what passed.",
    level: "intermediate",
    pages: ["agent-evals", "regression-testing-agents", "testing-mcp-tools", "release-gates", "from-production-to-tests", "observing-agents", "evals-vs-unit-tests", "llm-as-judge-vs-deterministic-checks"],
    next: "operations"
  },
  {
    id: "operations",
    title: "Running AI in production",
    shortTitle: "Running in production",
    summary: "A production checklist, LLM and MCP gateways, cost caps, signed webhooks, self-hosting, retention, audit trails, and identity: SSO, MFA, roles and keys.",
    level: "intermediate",
    pages: ["production-checklist-for-ai-agents", "llm-gateway-vs-mcp-gateway", "llm-cost-control", "webhooks-and-schedules-for-agents", "self-hosting-ai-agents", "ai-data-retention-and-erasure", "audit-trails-for-agents", "identity-for-ai-platforms", "opentelemetry-genai-conventions", "opentelemetry-collector-for-agents", "tracing-vs-logging-for-llm-apps", "rate-limits-vs-budgets", "openai-compatible-api-gateway", "sso-vs-scim", "saml-vs-oidc", "oidc-sso-with-keycloak", "saml-sso-setup"],
    next: "governance"
  },
  {
    id: "governance",
    title: "AI governance",
    shortTitle: "AI governance",
    summary: "The rules and standards for AI systems, the EU AI Act, NIST AI RMF and ISO/IEC 42001, and the approvals and records that put them into practice.",
    level: "intermediate",
    pages: ["what-is-ai-governance", "eu-ai-act-risk-levels", "eu-ai-act-high-risk-requirements", "eu-ai-act-provider-vs-deployer", "eu-ai-act-gpai-obligations", "nist-ai-rmf-explained", "nist-generative-ai-profile", "iso-42001-explained", "iso-42001-vs-iso-27001", "nist-ai-rmf-vs-iso-42001"],
    next: "data-protection"
  },
  {
    id: "data-protection",
    title: "Data protection for AI",
    shortTitle: "Data protection",
    summary: "Personal data, PII, anonymisation, retention and secrets: the general data protection ideas every AI system has to handle.",
    level: "intermediate",
    pages: ["pii-vs-personal-data", "anonymization-vs-pseudonymization", "gdpr-for-ai-systems", "data-controller-vs-processor", "data-minimisation-for-llm-apps", "dpia-for-ai", "secrets-management-for-ai-apps", "encryption-at-rest-vs-in-transit"],
    next: "tools"
  },
  {
    id: "tools",
    title: "AI tools explained",
    shortTitle: "AI tools",
    summary: "Neutral explainers of the tools around AI apps: vector databases, embeddings, model providers, observability and agent frameworks.",
    level: "beginner",
    pages: ["what-are-embeddings", "what-is-a-vector-database", "vector-database-vs-relational-database", "cosine-similarity-vs-dot-product", "hnsw-vs-ivf", "bm25-vs-vector-search", "qdrant-explained", "pgvector-explained", "llm-observability-explained"],
    next: "mcp-servers"
  },
  {
    id: "mcp-servers",
    title: "MCP servers with an agent",
    shortTitle: "MCP servers",
    summary: "Run open-source MCP servers under an agent, with allow-lists, approvals and tests, then build your own server in TypeScript or Python.",
    level: "intermediate",
    pages: ["import-mcp-json-config", "filesystem-mcp-server", "github-mcp-server", "postgres-mcp-read-only", "fetch-mcp-server", "git-mcp-server", "playwright-mcp-server", "memory-mcp-server", "time-and-everything-servers", "build-a-minimal-mcp-server", "build-mcp-server-typescript", "build-mcp-server-python", "mcp-server-resources-and-prompts", "remote-mcp-server-streamable-http", "add-oauth-to-mcp-server", "test-mcp-server-with-inspector"],
    next: "use-cases"
  },
  {
    id: "use-cases",
    title: "AI agents by job",
    shortTitle: "Use cases",
    summary: "Agent patterns for real jobs: ticket and incident triage, reporting, docs Q&A, reviews and approvals, each with a sample to import.",
    level: "intermediate",
    pages: ["support-ticket-triage-agent", "incident-triage-agent", "data-reporting-agent", "internal-docs-qa-agent", "security-questionnaire-agent", "code-review-agent", "refund-approval-agent", "research-agent-with-citations", "email-to-structured-data", "scheduled-monitoring-agent", "slack-assistant-with-tools", "sales-crm-enrichment-agent", "brand-and-web-extraction", "agent-as-mcp-tool-for-ide"],
    next: "troubleshooting"
  },
  {
    id: "troubleshooting",
    title: "Troubleshooting MCP and agents",
    shortTitle: "Troubleshooting",
    summary: "What common MCP and agent errors mean, which side causes them, and how to fix them, from connection closed to invalid params.",
    level: "intermediate",
    pages: ["mcp-error-32000-connection-closed", "spawn-npx-enoent", "mcp-env-vars-not-passed", "mcp-server-shows-no-tools", "mcp-session-not-found-404", "mcp-request-timed-out", "mcp-unsupported-protocol-version", "json-rpc-32601-method-not-found", "json-rpc-32602-invalid-params", "mcp-tool-result-too-large", "filesystem-mcp-access-denied", "mcp-oauth-invalid-client", "failed-to-fetch-authorization-server-metadata", "mcp-403-insufficient-scope", "model-does-not-call-tools", "agent-stuck-in-tool-loop"],
    next: "/recipes/"
  }
];

/** The suggested first steps on /learn/, as docs paths. Pages that do not exist yet are skipped. */
export const START_HERE: string[] = [
  "/learn/mcp/what-is-mcp",
  "/learn/agents/what-is-an-ai-agent",
  "/recipes/zero-key-mcp-agent",
  "/learn/security/prompt-injection",
  "/learn/testing/regression-testing-agents"
];

export const trackById = (id: string): Track | undefined => TRACKS.find((track) => track.id === id);

/** `learn/agents/what-is-an-ai-agent.md` → { track: "agents", slug: "what-is-an-ai-agent" }. */
export function guideOf(relativePath: string): { track: string; slug: string } | null {
  const match = relativePath.match(/^learn\/([^/]+)\/([^/]+)\.md$/);
  return match && match[2] !== "index" ? { track: match[1], slug: match[2] } : null;
}

export interface TrackStep {
  /** Docs path, `/learn/agents/what-is-an-ai-agent`. */
  path: string;
  /** For a guide: its track's title when the step leaves the track. */
  label?: string;
}

export interface TrackPosition {
  track: Track;
  /** Position among the published guides of the track, from 0. */
  index: number;
  /** The published guides of the track, in order. */
  published: string[];
  previous: string | null;
  /** The next guide in the track, or the hand-off when this is the last published one. */
  next: TrackStep | null;
  nextLeavesTrack: boolean;
}

/**
 * Where a guide sits in its track. `exists` says whether a docs path is published
 * (`/learn/agents/what-is-an-ai-agent`), so unwritten guides are skipped.
 */
export function trackPositionOf(relativePath: string, exists: (path: string) => boolean): TrackPosition | null {
  const guide = guideOf(relativePath);
  const track = guide ? trackById(guide.track) : undefined;
  if (!guide || !track || !track.pages.includes(guide.slug)) return null;
  const pathOf = (slug: string, id = track.id) => `/learn/${id}/${slug}`;
  const published = track.pages.filter((slug) => slug === guide.slug || exists(pathOf(slug)));
  const index = published.indexOf(guide.slug);
  const previous = index > 0 ? pathOf(published[index - 1]) : null;
  if (index < published.length - 1) {
    return { track, index, published, previous, next: { path: pathOf(published[index + 1]) }, nextLeavesTrack: false };
  }
  // The last published guide: hand over to the next track's first published guide, or to a docs page.
  let target = track.next;
  const seen = new Set([track.id]);
  while (!target.startsWith("/")) {
    const following = trackById(target);
    if (!following || seen.has(following.id)) break;
    seen.add(following.id);
    const first = following.pages.find((slug) => exists(pathOf(slug, following.id)));
    if (first) return { track, index, published, previous, next: { path: pathOf(first, following.id), label: following.title }, nextLeavesTrack: true };
    target = following.next;
  }
  // A docs path may be a guide in another track: label it with that track, like a track hand-off.
  const targetTrack = target.startsWith("/") ? (guideOf(`${target.slice(1)}.md`)?.track ?? "") : "";
  const label = targetTrack && targetTrack !== track.id ? trackById(targetTrack)?.title : undefined;
  const next = target.startsWith("/") && exists(target) ? { path: target, ...(label ? { label } : {}) } : { path: "/learn/" };
  return { track, index, published, previous, next, nextLeavesTrack: true };
}
