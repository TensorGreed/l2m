---
title: "Secrets management for AI apps: API keys done right"
sidebarTitle: "Secrets management for AI apps"
description: "How to handle model provider API keys and other secrets in an AI app: where to store them, scoping, rotation, keeping them out of prompts and logs, leaks."
level: intermediate
related: [system-prompt-leakage, system-prompt, data-minimisation]
---

# Secrets management for AI apps

An AI application holds secrets: API keys for model providers, tokens for the tools and MCP servers it calls, database and vector store credentials. Managing them means keeping each one out of source code, prompts and logs, delivering it to the running service from a secret store or a mounted file, giving it only the access that service needs, rotating it, and having a plan for when one leaks. The OWASP Secrets Management Cheat Sheet and NIST SP 800-57 Part 1 cover the practice; this page applies them to an app that calls language models.

## What counts as a secret

The OWASP cheat sheet lists "Application Programming Interface (API) keys, database credentials, Identity and Access Management (IAM) permissions, Secure Shell (SSH) keys, certificates, etc." In an AI app, that includes:

- **Model provider API keys.** Whoever holds one can spend your account's quota and money, and reach whatever else the provider lets that key do.
- **Tool and connector credentials**: tokens for MCP servers, CRMs, ticketing and payment systems the agent calls.
- **Data store credentials**: databases, vector stores, object storage holding documents for retrieval.
- **Signing secrets**: webhook HMAC keys, session signing keys, encryption keys.

The cheat sheet also warns that "services share the same secrets", which "makes identifying the source of compromise or leak challenging". One key per service and per environment avoids that.

## Where secrets leak in an AI app

- **Source code and config.** OWASP notes that organisations have secrets "hardcoded within the source code in plaintext, littered throughout configuration files". A key committed once stays in the repository history.
- **Prompts.** Anything in a prompt can come back out in an answer. OWASP's LLM07:2025, System Prompt Leakage, says that "the system prompt should not be considered a secret, nor should it be used as a security control", that "sensitive data such as credentials, connection strings, etc. should not be contained within the system prompt language", and that such information should be externalised "to the systems that the model does not directly access". A tool's credential stays with the tool, loaded by its code at runtime, never in the text the model sees. See <Term id="system-prompt-leakage">system prompt leakage</Term>.
- **Logs and traces.** Request logs, debug dumps and error messages copy headers and arguments. The cheat sheet says secrets should "never be logged (must implement either an encryption or masking approach in place to avoid logging plaintext secrets)".
- **Front-end code.** Anything shipped to a browser or a mobile app can be read by its user. A provider key in a front-end bundle is a published key; call the model from your server.
- **Environment variables and container images.** Covered next.

## Environment variables, files or a secret manager

Advice differs here, so it helps to see both sides. The Twelve-Factor App method "stores config in environment variables", including "credentials to external services", because "unlike config files, there is little chance of them being checked into the code repo accidentally". The OWASP cheat sheet (as of 22 December 2026) says to "avoid passing secrets through environment variables where feasible, as environment variables risk exposure through process listing, child-process inheritance, crash dumps, and application diagnostic logs". For containers, it calls environment variables "not recommended unless the other methods are not possible".

| Method | How it works | Strengths | Watch out for |
|---|---|---|---|
| Hard-coded in code or image | Literal in source, `ENV`/`ARG` in a Dockerfile | None | OWASP: secrets "should never be hardcoded using docker ENV or docker ARG commands"; they "can easily leak with the container definitions" |
| Environment variable | The platform sets `MODEL_API_KEY` at start | Simple, language-neutral, kept out of the repo | Readable by child processes, crash dumps and diagnostic output |
| Mounted file | The orchestrator mounts a file, for example `/run/secrets/model_api_key` | File permissions; not inherited like environment variables | OWASP: mounted by the orchestrator, "never built-in" |
| Secret manager | The service fetches the secret at start from a dedicated store (a cloud secret manager or a self-hosted vault) | Central access policy, audit log, rotation, short-lived credentials | Availability: OWASP says these systems "sit on the critical path for application availability" |

OWASP's general advice is to centralise: "Centralizing secrets storage reduces secret sprawl and enables uniform enforcement of lifecycle, access, and auditing policies." Methods can be combined: the secret manager is the source, and the platform delivers the value as a file or variable.

## The lifecycle: create, use, rotate, revoke

NIST SP 800-57 Part 1 Rev. 5 (May 2020) is about cryptographic keys, but its lifecycle can be applied to API keys by analogy. A key passes through states between generation and destruction (Section 7): pre-activation, active, suspended, deactivated, compromised and destroyed. The four phases are pre-operational, operational, post-operational and destroyed, and "a key shall not be able to transfer back to any previous phase" (Section 8).

The central idea is the **cryptoperiod**: "the time span during which a specific key is authorized for use by legitimate entities or the keys for a given system will remain in effect" (Section 5.3). Among other things, a suitable cryptoperiod "limits the amount of exposure if a single key is compromised". NIST lists factors that affect its length, including "the operating environment", "personnel turnover", "the number of nodes in a network that share a common key" and "the number of copies of a key and the distribution of those copies". And: "If a key is compromised, its cryptoperiod shall no longer be considered valid."

The OWASP cheat sheet applies this to secrets in general:

- **Create** secrets with a cryptographically secure random generator and "scope newly created credentials to the minimum privileges required".
- **Distribute** them over authenticated, encrypted channels, never "via messaging systems such as email or SMS".
- **Rotate** "machine credentials and API keys through automated workflows". Frequency "should align with credential privilege, exposure surface, provider lease policies, and operational risk rather than an arbitrary calendar schedule", and rotation "must be triggered immediately upon suspected compromise".
- **Revoke** "when they are no longer required, when associated workloads are decommissioned, or upon any suspicion of compromise".
- **Expire** them with explicit validity bounds where supported.

For services that accept two live keys at once, OWASP describes **dual-credential phased rotation**: "introduce a new credential, migrate consumers during a bounded overlap period, and revoke the old credential once migration is complete". Where your model provider lets you create several keys per project, that is the pattern that avoids downtime. Note also that "updating a delivered secret file does not automatically update credentials cached in memory by a running application": the service must reload or restart.

## Scope every key

The cheat sheet asks for "the principle of least privilege across all secrets infrastructure", with access "scoped strictly to the specific secrets and operations required for each workload". For an AI app:

- one provider key per service and per environment, so a leak in staging does not touch production, and a spend spike points at one service;
- the narrowest permissions and spending limits the provider offers for that key;
- read-only credentials for retrieval, so the agent that searches documents cannot change them;
- separate production and development secret stores where the tool cannot restrict access inside one store, as the cheat sheet suggests.

Record an owner, purpose, environment and rotation date for each secret. OWASP lists this metadata so that audits, ownership changes and rotation are possible.

## Loading a key in code

The script reads the provider key from a mounted file (`MODEL_API_KEY_FILE`) or an environment variable (`MODEL_API_KEY`), refuses to start without it, and adds a logging filter that masks the key and bearer tokens. It logs a short fingerprint so you can tell which key is live without printing it.

```python
# Load a model provider API key at startup, refuse to run without it,
# and keep it out of the logs. Python 3 standard library only.
import hashlib
import logging
import os
import re
import sys

def load_secret(name):
    """Read NAME from a mounted file (NAME_FILE) or the environment (NAME)."""
    path = os.environ.get(f"{name}_FILE")
    if path:
        with open(path, encoding="utf-8") as f:
            value = f.read().strip()
    else:
        value = os.environ.get(name, "").strip()
    if not value or value.lower() in {"changeme", "your-key-here", "xxx"}:
        sys.exit(f"{name} is missing or a placeholder: refusing to start")
    return value

class Redact(logging.Filter):
    """Replace known secret values and bearer tokens in every log record."""
    def __init__(self, secrets):
        super().__init__()
        self.secrets = [s for s in secrets if s]
    def filter(self, record):
        text = record.getMessage()
        for s in self.secrets:
            text = text.replace(s, "[REDACTED]")
        text = re.sub(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]+", r"\1[REDACTED]", text)
        record.msg, record.args = text, None
        return True

def fingerprint(secret):
    """A short, non-reversible id: tells you which key is live, not the key."""
    return hashlib.sha256(secret.encode()).hexdigest()[:8]

api_key = load_secret("MODEL_API_KEY")

log = logging.getLogger("app")
handler = logging.StreamHandler(sys.stdout)
handler.addFilter(Redact([api_key]))
log.addHandler(handler)
log.setLevel(logging.INFO)

log.info("started with MODEL_API_KEY fingerprint %s", fingerprint(api_key))

headers = {"Authorization": f"Bearer {api_key}"}   # goes to the provider only
prompt = "Summarise this support ticket."           # the key never goes here
log.info("calling model, headers=%s", headers)
log.info("error from provider: invalid key %s", api_key)
log.info("prompt=%r", prompt)
log.info("retrying with Bearer sk-other-key-5678")  # a key the filter was not given
```

Save it as `keys.py`. Without a key, it stops:

```text
$ python3 keys.py
MODEL_API_KEY is missing or a placeholder: refusing to start
```

With a test key, the key never reaches the log:

```text
$ MODEL_API_KEY=test-key-0123456789abcdef python3 keys.py
started with MODEL_API_KEY fingerprint 0813ba6d
calling model, headers={'Authorization': 'Bearer [REDACTED]'}
error from provider: invalid key [REDACTED]
prompt='Summarise this support ticket.'
retrying with Bearer [REDACTED]
```

The same output appears with `MODEL_API_KEY_FILE` pointing at a file that holds the key. The filter only sees records that pass through this handler, and it does not touch exception tracebacks, so it is a safety net, not a reason to log headers. A truncated hash like this is only safe for long, random keys; never fingerprint a short password this way.

## When a key leaks

OWASP's incident response section lists four containment steps, in this order:

1. **Revocation**: "Keys that were exposed should undergo immediate revocation."
2. **Rotation**: "A new secret must be able to be quickly created and implemented, preferably via an automated process".
3. **Deletion**: remove the revoked secret from where it was exposed, "including secrets discovered in code or logs". Rewriting git history can remove it from a repository, but the cheat sheet warns it "will break any other links to a given commit".
4. **Logging**: responders need to know "Who had access?", "When did they use it?" and "When was it previously rotated?"

For a model provider key, also check the provider's usage and billing records for unexpected use during the exposure window. NIST adds that "a compromise-recovery plan shall be documented and easily accessible", naming who to notify, who recovers, how to obtain a new key and "an inventory of all cryptographic keys". Write that plan before the first leak, with the list of every key, its owner and where it is used.

## A short checklist

- No secrets in code, images, prompts, system prompts or front-end bundles.
- Keys delivered at runtime from a secret store, as a mounted file or, if nothing else is possible, an environment variable.
- One key per service and environment, with the least privilege and spend limits available.
- Automated rotation with an overlap window, and immediate rotation on suspicion.
- Logs masked, and secret access audited.
- A written leak plan: revoke, rotate, delete, review.

## Further reading

- [Secrets Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html) (OWASP Cheat Sheet Series)
- [NIST SP 800-57 Part 1 Rev. 5, Recommendation for Key Management: Part 1 – General](https://csrc.nist.gov/pubs/sp/800/57/pt1/r5/final) (NIST): Sections 5.3, 5.5, 7 and 8
- [LLM07:2025 System Prompt Leakage](https://genai.owasp.org/llmrisk/llm072025-system-prompt-leakage/) (OWASP GenAI Security Project)
- [III. Config](https://12factor.net/config) (The Twelve-Factor App)
- Related guides: [Data minimisation for LLM apps](/learn/data-protection/data-minimisation-for-llm-apps), [DPIAs for AI systems](/learn/data-protection/dpia-for-ai), [GDPR and AI systems](/learn/data-protection/gdpr-for-ai-systems), [Encryption at rest vs in transit](/learn/data-protection/encryption-at-rest-vs-in-transit)
