---
title: "MCP quiz: 15 questions on the 2026-07-28 spec"
sidebarTitle: "MCP quiz"
description: "Test what you know about the Model Context Protocol: 15 multiple-choice questions on the 2026-07-28 spec, each with the answer, why, and a guide to read."
level: intermediate
about: model-context-protocol
related: [model-context-protocol, mcp-host, mcp-client, mcp-server, elicitation, streamable-http, tool-annotations]
---

# MCP quiz: test what you know

Fifteen multiple-choice questions on the <Term id="model-context-protocol">Model Context Protocol</Term>. The answers follow the current revision of the specification, 2026-07-28; where a question depends on an earlier revision, the answer says so. Pick an answer, then open it to see why and which guide covers the topic. For open questions with short answers, see [MCP interview questions](/learn/mcp/mcp-interview-questions).

## Architecture and lifecycle

**1. How many MCP servers does one MCP client talk to?**

- A. One
- B. As many as the host configures
- C. One per tool
- D. None: the host talks to servers directly

::: details Answer
**A.** The specification's architecture page says a host "creates and manages multiple clients, with each client having a 1:1 relationship with a particular server." A host that uses five servers runs five clients. See [Hosts, clients and servers](/learn/mcp/hosts-clients-servers).
:::

**2. Which request must every 2026-07-28 server implement?**

- A. `initialize`
- B. `ping`
- C. `server/discover`
- D. `tools/list`

::: details Answer
**C.** "Servers **MUST** implement" `server/discover`, which returns the server's supported versions, capabilities and identity. Clients may call it first but do not have to. `initialize` belongs to 2025-11-25 and earlier; 2026-07-28 removed it, and removed `ping` too. `tools/list` is only for servers that offer tools. See [MCP lifecycle and capabilities](/learn/mcp/mcp-lifecycle-and-capabilities).
:::

**3. A 2026-07-28 client sends `tools/call`. Where are its protocol version and capabilities?**

- A. In the `initialize` request it sent first
- B. In `_meta` on this request
- C. In an `Mcp-Session-Id` header
- D. Nowhere: the server assumes the latest version

::: details Answer
**B.** Every request carries `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in `_meta`; both are required. A request that lacks one is malformed, and the server "**MUST** reject it with JSON-RPC error code `-32602` (Invalid params)", with HTTP 400 on HTTP. In 2025-11-25 they were sent once, in `initialize`. See [MCP lifecycle and capabilities](/learn/mcp/mcp-lifecycle-and-capabilities).
:::

**4. A tool needs a capability the client did not declare on this request. What does the server return?**

- A. A tool result with `isError: true`
- B. `MissingRequiredClientCapabilityError`, code `-32021`
- C. HTTP 403
- D. Nothing: it uses the capability anyway

::: details Answer
**B.** "A server **MUST NOT** rely on capabilities the client has not declared." If it cannot process the request without one, it returns `MissingRequiredClientCapabilityError` (`-32021`), listing the missing capabilities in `data.requiredCapabilities`; on HTTP the status is 400. See [MCP elicitation explained](/learn/mcp/mcp-elicitation-explained), whose sample triggers this error.
:::

## Transports

**5. What are the standard transports in 2026-07-28?**

- A. stdio and WebSocket
- B. stdio and Streamable HTTP
- C. Streamable HTTP and HTTP+SSE
- D. Streamable HTTP only

::: details Answer
**B.** The transports page lists two: stdio, "newline-delimited messages over the standard streams of a client-launched subprocess", and Streamable HTTP, where "each message is an HTTP POST to a single MCP endpoint". The older HTTP+SSE transport is deprecated. See [MCP transports](/learn/mcp/transports).
:::

**6. A Streamable HTTP server gets a request whose `Origin` header is present but not one it allows. What must it do?**

- A. Process it and log a warning
- B. Answer 401 Unauthorized
- C. Answer 403 Forbidden
- D. Close the connection without an answer

::: details Answer
**C.** "Servers **MUST** validate the `Origin` header on all incoming connections to prevent DNS rebinding attacks", and if it "is present and invalid, servers **MUST** respond with HTTP 403 Forbidden." The same section says a local server SHOULD bind only to 127.0.0.1. See [Run an MCP server over Streamable HTTP](/learn/mcp-servers/remote-mcp-server-streamable-http).
:::

**7. On Streamable HTTP in 2026-07-28, how does a client cancel a request it sent?**

- A. It sends `notifications/cancelled`
- B. It closes that request's response stream
- C. It sends a DELETE to the endpoint
- D. It cannot cancel

::: details Answer
**B.** "Closing the SSE response stream is the cancellation signal", and "No `notifications/cancelled` message is required or expected." On stdio there is no per-request stream, so the client "**MUST** send a `notifications/cancelled` notification". See [MCP transports](/learn/mcp/transports).
:::

**8. The response stream for a long `tools/call` breaks halfway. What does a 2026-07-28 client do?**

- A. Reconnect with `Last-Event-ID` to resume the stream
- B. Send the same request again with the same id
- C. Send it again as a new request with a new id
- D. Wait for the server to push the result later

::: details Answer
**C.** 2026-07-28 removed stream resumability and redelivery (Major change 9): "A broken response stream loses the in-flight request; clients **MUST** re-issue it as a new request with a new request ID". `Last-Event-ID` resumption is from 2025-11-25 and earlier. Re-issuing a tool call that has side effects is only safe if the tool is idempotent; see [idempotency](/glossary/idempotency) and [migrate from SSE to Streamable HTTP](/learn/mcp/migrate-mcp-sse-to-streamable-http).
:::

## Server requests and input

**9. In 2026-07-28, how does a server ask the client for something in the middle of a tool call, such as an answer from the user?**

- A. It sends its own JSON-RPC request on the response stream
- B. It answers the `tools/call` with `resultType: "input_required"` and the request in `inputRequests`
- C. It sends a notification and waits
- D. It cannot; servers only answer

::: details Answer
**B.** This is the Multi Round-Trip Requests pattern (Major change 7). The client gathers the answers and retries the original request with them in `inputResponses`. Only `tools/call`, `resources/read` and `prompts/get` may return `input_required`. See [MCP elicitation explained](/learn/mcp/mcp-elicitation-explained) and [MCP sampling explained](/learn/mcp/mcp-sampling-explained).
:::

**10. The `input_required` result carries a `requestState`. What must the client do with it?**

- A. Decode it to show the user what the server stored
- B. Send it back exactly as received on the retry
- C. Drop it if the user answered
- D. Reuse it on its other requests to the same server

::: details Answer
**B.** The client "**MUST** echo back the exact value of that field when retrying the original request". It "**MUST NOT** inspect, parse, modify, or make any assumptions about" its contents, and it must not use it on other requests. The retry also needs a different JSON-RPC id: "The JSON-RPC `id` **MUST** be different between the initial request and the retry". See [MCP sampling explained](/learn/mcp/mcp-sampling-explained).
:::

**11. A server needs the user's API key for a third-party service. Which elicitation mode may it use?**

- A. Form mode, with a password field
- B. Form mode, if the client declared it
- C. URL mode
- D. Either, if the user agrees

::: details Answer
**C.** "Servers **MUST NOT** use form mode elicitation to request sensitive information such as passwords, API keys, access tokens, or payment credentials" and "**MUST** use URL mode" for them. The key is entered on the server's own page and never passes through the client. See [MCP elicitation explained](/learn/mcp/mcp-elicitation-explained#url-mode).
:::

**12. The user closes an elicitation dialog without choosing anything. Which action does the client return?**

- A. `accept` with empty `content`
- B. `decline`
- C. `cancel`
- D. None: it does not answer

::: details Answer
**C.** `cancel` means the user "dismissed without making an explicit choice", such as closing the dialog or pressing Escape. `decline` is an explicit no. In 2026-07-28 the client sends either one back in `inputResponses` on the retry. See [MCP elicitation explained](/learn/mcp/mcp-elicitation-explained#the-three-answers).
:::

**13. Which of these is deprecated in the 2026-07-28 revision?**

- A. Elicitation
- B. Sampling
- C. Tools
- D. Resources

::: details Answer
**B.** The changelog deprecates "the Roots, Sampling, and Logging features" (SEP-2577); the deprecated features registry gives the earliest removal as the "First revision released on or after 2027-07-28". Elicitation is not deprecated, though its URL mode lost `elicitationId` and the completion notification. See [MCP sampling explained](/learn/mcp/mcp-sampling-explained).
:::

## Tools and authorization

**14. A tool from a server you do not trust says `readOnlyHint: true`. What does the specification say about that?**

- A. The client may skip approval for it
- B. The client must treat the annotation as untrusted
- C. The server is bound by it
- D. It only applies to resources

::: details Answer
**B.** The tools page says clients "**MUST** consider tool annotations to be untrusted unless they come from trusted servers". An annotation describes the tool; it does not enforce anything. See [Tool annotations](/learn/mcp/tool-annotations).
:::

**15. An MCP client gets an OAuth access token for a remote server. What must it include in the authorization and token requests?**

- A. The `resource` parameter with the server's canonical URI
- B. The user's password
- C. The server's own client secret
- D. Nothing beyond PKCE

::: details Answer
**A.** "MCP clients **MUST** implement Resource Indicators for OAuth 2.0 as defined in RFC 8707" and use the server's canonical URI, so the token is issued for that server. The server, in turn, "**MUST** validate that access tokens were issued specifically for them as the intended audience". PKCE is required too, but it is not enough on its own. See [MCP authorization](/learn/mcp/authorization).
:::

## Further reading

- [MCP specification 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28) and its [key changes](https://modelcontextprotocol.io/specification/2026-07-28/changelog) (modelcontextprotocol.io)
- [MCP specification 2026-07-28: Transports](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports) and [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) (modelcontextprotocol.io)
- [MCP specification 2026-07-28: Multi Round-Trip Requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr) (modelcontextprotocol.io)
- [MCP specification 2026-07-28: Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) (modelcontextprotocol.io)
- Related guides: [What is MCP?](/learn/mcp/what-is-mcp), [MCP interview questions](/learn/mcp/mcp-interview-questions), [MCP lifecycle and capabilities](/learn/mcp/mcp-lifecycle-and-capabilities), [MCP transports](/learn/mcp/transports)
