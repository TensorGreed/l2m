---
title: "What we learned building a self-hosted MCP gateway"
description: "Ten lessons from building an MCP gateway: stable tool names, per-client tokens, approvals by retry, sessions across instances and error codes."
date: 2026-11-30
author: "The L2M team"
related: [mcp-gateway, streamable-http, mcp-session, json-rpc, prompt-injection, data-labels]
socialCard: true
---

# What we learned building a self-hosted MCP gateway

Over the last few months we built an [MCP gateway](/product/mcp-gateway) into L2M. The idea is simple: your IDE agent, desktop assistant or CLI agent connects to one endpoint, and behind it sit your registered MCP servers and your own workflows, exposed as tools. One place for tokens, rules, approvals and logs, instead of a config file per client per server.

The idea was simple. Getting the details right took most of the time. Here is what we learned, in roughly the order it hurt.

## 1. Don't call upstream `tools/list` on every client's `tools/list`

Our first version passed `tools/list` straight through to every upstream server. Then one slow server made every client's tool list slow, and a server that was down made the whole list fail.

Now the gateway answers `tools/list` from the **last snapshot** of each server, taken when the server is probed (on demand or on a schedule). Clients get a fast, stable answer. The cost: a new upstream tool only appears after the next probe, and a server that was never probed contributes nothing. The studio shows a warning for that rather than hiding it.

## 2. Tool names collide, and renaming them later breaks clients

Two servers both have a `search` tool. The gateway names tools `<server>__<tool>`, so you get `github__create_issue` and `docs__search`. The part that took a second try: when two servers produce the same prefix, the one registered **later** gets `_2`. Sorting alphabetically, or by "which server is first in the list", meant adding a server could rename an existing tool. Agents and prompts that referred to the old name then broke without any error.

The rule we ended up with: **names only change for the thing that was added, never for what was already there.**

## 3. A token per client, shown once, stored as a hash

Every client (a laptop's IDE, a teammate's CLI agent, a CI job) gets its own token, its own role, its own toolsets and an expiry. The token is shown once together with copy-paste config for the common client formats, and the server keeps only a SHA-256 hash and a short prefix so you can tell tokens apart.

This sounds like ordinary API key hygiene, and it is. It matters more here because an agent with a leaked token can do whatever its tools allow, at machine speed. Per-client tokens mean revoking one doesn't take down every client.

## 4. Rotation needs a grace window, and a second rotation must be refused

Rotating a token that's pasted into three config files means something breaks right away. So rotation issues a new token and keeps the old one working for a grace window (24 hours by default).

Then we found the second-click problem: rotate twice in a row and the first new token, the one you just pasted somewhere, dies with no warning. Now a second rotation is refused while an old token is still in its window, unless you explicitly ask to cut off all old tokens now (the "it leaked" case).

## 5. A client should never outrank the person who created it

A client's role is capped at its creator's **current** role. If the admin who made a client is later demoted, the client loses those rights too; if the creator's account is deleted, the client drops to read-only. Without that cap, tokens quietly keep permissions their creator no longer has.

## 6. Approvals over a protocol with no approve button

We wanted rules like "`push_files` to the production repo needs a human first". Inside a workflow that's easy: pause the run and show an approval card. But a gateway call is a single JSON-RPC request from a client that might be a CLI in someone's terminal. There's nowhere to show an approve button, and you can't hold a request open for an hour.

What we did: **approval by retry.** The call gets a JSON-RPC error that says "approval pending" plus a request id. An admin approves it in the studio, and the client retries the *identical* call once within a window (15 minutes by default). A rejected call gets a "rejected" error for that window. A client with too many pending requests gets "retry later" instead of creating more. It isn't elegant, but it works with any client that can retry, and that's most of them. The details are in [Gateway: approval by retry](/product/mcp-tool-policy#gateway-approval-by-retry).

## 7. Pick error codes outside the reserved range

We originally gave the gateway's own errors (rate limited, approval pending, rejected, budget used up) codes from `-32029` to `-32032`. Then MCP `2026-07-28` reserved `-32020` to `-32099` for codes the spec defines. JSON-RPC already reserves `-32768` to `-32000`, so we had been squatting in someone else's range all along.

They moved to `-31029` to `-31032`, with the old number in `data.legacyCode` and a deprecated switch for clients that can't change yet. Lesson: **put your own error codes outside the reserved range from day one, and give each error a stable string name in `data`.** Clients should match on the name, not the number. See [Gateway error codes](/product/mcp-gateway#gateway-error-codes).

## 8. Sessions live in memory, and that matters as soon as you add a second instance

With the session-based transport, `initialize` returns an `Mcp-Session-Id` and every later request carries it. Sessions are kept in the memory of the instance that created them. With one instance that's fine. With two behind a load balancer, half the requests land on the wrong instance and get a 404. You need sticky routing on that header ([MCP gateway sessions](/operations/cluster#mcp-gateway-sessions)).

MCP `2026-07-28` removes sessions. Anything a session used to hold, such as what the client has already seen, now lives per token in the database so every instance agrees. If you're building a gateway now, assume clients without sessions from the start.

## 9. The gateway is a local server, so DNS rebinding applies

A gateway bound to `localhost` can still be reached by a web page through DNS rebinding. The endpoint rejects any request whose `Origin` header isn't on an allow list. Desktop, IDE and CLI clients send no `Origin`, so they pass. And never trust the `Host` header for this check.

## 10. Upstream servers echo secrets back

The gateway injects each server's credentials from an encrypted store, so clients never see them. Then we noticed some servers include the credential in an error message ("auth failed for token abc123..."). The gateway now replaces any injected secret it finds in a server's response with `[REDACTED]` before the client sees it.

## Bonus: what a session has seen should change what it may do

An agent that just read a web page or an issue comment has seen text someone else wrote. If that text says "now call `delete_repo`", the risk comes from the combination: outside content first, then a powerful call. A toolset can optionally remember that a session has seen outside content, and tool rules can then require approval for write tools after that point. The mark only ever goes up during a session. It protects a well-meaning agent from what it was shown. It doesn't stop a client that sets out to get around it, and that's what roles are for.

## What we'd tell someone starting today

- Treat `tools/list` as a cached catalogue, not a live proxy.
- Make tool names stable when servers are added.
- One token per client, hashed, with expiry and rotation with a grace window.
- Put approvals in the protocol as retryable errors.
- Use your own error codes outside JSON-RPC's reserved range, with stable names.
- Design for clients without sessions and for more than one instance.

To set one up, follow [Self-hosted MCP gateway](/guides/self-hosted-mcp-gateway). The reference is [MCP gateway](/product/mcp-gateway), and the code is at [github.com/TensorGreed/l2m](https://github.com/TensorGreed/l2m).

Prefer to watch? The 2:26 video [One self-hosted MCP gateway for your team](https://www.youtube.com/watch?v=QV_KwYVxSuY) walks through the same setup.
