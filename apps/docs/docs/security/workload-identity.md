---
title: "Workload identity for MCP gateway clients"
description: "Let workloads call the L2M MCP gateway with short-lived tokens from issuers you trust, or with certificates from a pinned CA, instead of a stored client token."
---

# Workload identity for MCP gateway clients

An MCP gateway client normally signs in with its own client token (`l2m_mcp_…`). A workload that already gets
short-lived tokens from an identity provider (a Kubernetes service account, a SPIFFE JWT-SVID, a CI job's OIDC token, a
client-credentials token from your identity provider) can use those instead, so no long-lived token has to be stored
next to it.

Everything here is optional. With no trusted issuer, the gateway accepts client tokens only, as before, and existing
clients keep working unchanged. It applies to `/mcp/*` only; the [`/v1` AI gateway](../product/ai-gateway.md) keeps
using client tokens.

## How a token is checked

L2M is only the protected resource: it never issues tokens and runs no authorization server. A token is accepted when
all of these hold:

- Its `iss` is exactly a **trusted issuer** that is turned on, and its signature checks against that issuer's keys
  (`RS*`, `PS*` or `ES*`; never `none` or `HS*`).
- Its `aud` names one of: the toolset's URL `<MCP_GATEWAY_PUBLIC_URL>/mcp/<toolset>`, the gateway's URL
  `<MCP_GATEWAY_PUBLIC_URL>/mcp`, or an extra audience listed on the issuer. A token whose audience includes the
  studio's own SSO client id (`OIDC_CLIENT_ID`) is always refused, so a sign-in token for the studio cannot be replayed
  at the gateway.
- It has `exp`, is not expired or not yet valid (`nbf`, `iat`), and lives at most 24 hours. Clock skew allowed:
  `MCP_GATEWAY_JWT_CLOCK_SKEW_SECONDS` (default 60).
- Its subject (the issuer's subject claim, `sub` by default) is listed as an **issuer identity** of an active client.
  The call then runs as that client: same role, toolsets, policies, limits, address list and audit trail.
- If it carries a certificate binding (`cnf.x5t#S256`, RFC 8705), the client certificate forwarded by your proxy must
  match it.

The gateway URLs come from `MCP_GATEWAY_PUBLIC_URL` only, never from the request's `Host` or `X-Forwarded-Host`. Trusted
issuers cannot be turned on until it is set.

A refused token gets `401` with a `WWW-Authenticate` header that names the toolset's protected resource metadata
(RFC 9728) at `<MCP_GATEWAY_PUBLIC_URL>/mcp/<toolset>/.well-known/oauth-protected-resource`, also served at
`/.well-known/oauth-protected-resource/mcp/<toolset>`. Refusals are audited as `mcp_gateway.jwt_refused` with the
reason (at most once a minute per issuer, address and reason); the token itself is never logged.

## Set it up

1. Set `MCP_GATEWAY_PUBLIC_URL` to the gateway's public base URL, for example `https://l2m.example.com`.
2. As an admin, open **MCP › Clients** and, under **Trusted issuers**, add the issuer: a name, its exact issuer URL,
   optionally the key set URL (otherwise read from the issuer's discovery document), extra audiences and the subject
   claim. **Test** reads its keys now and shows how many it found.
3. Pick the client, open **Identity** and add the issuer with the subject the workload's tokens carry. Several issuers
   and subjects may sign in as the same client; a given issuer and subject belongs to one client only.
4. Optional: once the workload signs in with its identity, turn **Client token** off. Its old token then gets `401`.
   The switch can be turned off only while the client has an issuer identity or a CA pin.

Adding, changing or removing issuers and identities asks for a recent MFA check when step-up is on
(`mcp_identity.change`) and is audited as `mcp_trusted_issuer.created`, `updated`, `deleted` and
`mcp_client.identities_updated`. Removing an issuer that clients still use removes their identities with it, after a
confirmation. The same settings are on the API: `/api/mcp/trusted-issuers` and `PUT /api/mcp/clients/:id/identities`.

## Recipes

**Kubernetes service account.** Issuer: the cluster's service account issuer (`kubectl get --raw
/.well-known/openid-configuration`). Subject: `system:serviceaccount:<namespace>:<name>`. Mount a projected token with
the gateway's URL as its audience and a short lifetime:

```yaml
volumes:
  - name: l2m-token
    projected:
      sources:
        - serviceAccountToken:
            path: token
            audience: https://l2m.example.com/mcp/agents
            expirationSeconds: 3600
```

The workload sends `Authorization: Bearer $(cat /var/run/secrets/l2m/token)`, reading the file again for each session,
since the kubelet rotates it.

**SPIFFE JWT-SVID.** Issuer: your SPIRE server's OIDC discovery provider. Subject: the SPIFFE ID, for example
`spiffe://example.org/ns/agents/sa/indexer`. Fetch the SVID with the toolset URL as audience.

**SPIFFE X.509-SVID (certificate only).** Instead of a token, pin the issuing CA: in the client's **Network** panel,
paste the SPIRE trust bundle's CA under **Issuing CA certificates** and set the **Certificate subject pin** to the
SPIFFE ID. Any certificate that CA issues for that ID is accepted, so rotation needs no change in L2M. With the client
token turned off, the client signs in with the certificate alone. This needs the forwarded client certificate set up
as in [Network controls](./network-controls.md#how-the-certificate-reaches-l2m).

**CI job OIDC token.** Issuer: the CI system's token issuer. Subject claim: `sub`, or a claim naming the repository or
job. Request the token with the gateway's URL as audience.

**Identity provider client credentials.** Register a client for the workload in your identity provider and an API
whose audience is the gateway's URL (or list the provider's audience on the issuer). Turn on **Accept only access
tokens typed at+jwt** when the provider issues RFC 9068 tokens, so ID tokens are refused.

## Token age for client tokens

`MCP_CLIENT_TOKEN_MAX_AGE_DAYS` (0 or unset = no limit) caps the expiry of every new or rotated client token at that
many days.

## Not supported

DPoP-bound tokens, L2M-issued tokens or client assertions, and TLS termination in the API itself (certificates always
come from your proxy).
