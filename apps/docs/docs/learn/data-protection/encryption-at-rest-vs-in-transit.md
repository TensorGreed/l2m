---
title: "Encryption at rest vs in transit: what each protects"
sidebarTitle: "Encryption at rest vs in transit"
description: "Encryption at rest protects stored data; encryption in transit protects it on the network. What each covers and misses, with AES-GCM and TLS 1.3 code."
level: intermediate
related: [encryption-at-rest, encryption-in-transit, personal-data, gdpr]
---

# Encryption at rest vs in transit

<Term id="encryption-at-rest">Encryption at rest</Term> protects data where it is stored: disks, files, database fields, backups. Someone who gets the storage without the key sees only ciphertext. <Term id="encryption-in-transit">Encryption in transit</Term> protects data while it moves between two endpoints, for example with TLS, so that someone on the network path can neither read it nor change it undetected. They protect against different attackers, so a system that handles personal or confidential data needs both. Neither protects data from software that holds the key or reads the plaintext at an endpoint.

## Encryption at rest

NIST SP 800-111, *Guide to Storage Encryption Technologies for End User Devices* (November 2007), describes storage encryption as "the process of using encryption and authentication to restrict access to and use of stored information". It is written for end user devices such as laptops and removable media; in this page's reading the same distinctions apply to servers. It describes three types of solution: full disk encryption, volume and virtual disk encryption, and file/folder encryption. Applications can also encrypt the data they store themselves, for example a single database column or each file an app writes.

The level you encrypt at decides what stays protected. SP 800-111, section 3.2:

- Full disk encryption: "When the device is booted, then FDE provides no protection; once the OS is loaded, the OS becomes fully responsible for protecting the unencrypted information."
- File/folder encryption "does not provide any protection for data outside the protected files or folders, including swap and hibernation files", and "cannot protect the confidentiality of filenames and other file metadata".
- For copies: "In many cases, especially for FDE and volume encryption, these products do not provide any protection for files copied or moved from the encrypted storage to another location", because they decrypt as part of the copy. "The target location is responsible for protecting the files, and no protection is provided in transit from the source to the target."

At-rest encryption ends where the data leaves the storage.

The guide also warns that "Storage encryption by itself cannot provide adequate security for stored information; additional security controls are needed".

## Encryption in transit

TLS is the standard protocol for encryption in transit. TLS 1.3 was first specified in RFC 8446 (August 2018); RFC 9846 (July 2026) now obsoletes it and is the current TLS 1.3 specification. RFC 9846 calls itself "a minor update to TLS 1.3 that retains the same version number and is backward compatible".

Section 1 of the RFC lists the properties the secure channel should provide:

- **Authentication**: "The server side of the channel is always authenticated; the client side is optionally authenticated."
- **Confidentiality**: "Data sent over the channel after establishment is only visible to the endpoints. TLS does not hide the length of the data it transmits", though endpoints can pad records to obscure lengths.
- **Integrity**: "Data sent over the channel after establishment cannot be modified by attackers without detection."

"Only visible to the endpoints" matters. The endpoint is wherever TLS terminates, for example a load balancer or reverse proxy in front of the application. From there to the application, the data is in plaintext unless that hop has its own TLS. And when the request reaches the server, it is decrypted: TLS does nothing for the data after that.

For TLS configuration, NIST SP 800-52 Rev. 2 (August 2019) gives guidance for US federal systems; it "requires support for TLS 1.3 by January 1, 2024". A planning note of 19 November 2026 says NIST will revise it as SP 800-52r3, including to "Align with the TLS 1.3 specification in RFC 9846".

## Side by side

| | Encryption at rest | Encryption in transit |
|---|---|---|
| Protects | Stored data: disks, files, database fields, backups | Data moving over a network between two endpoints |
| Main threat | Lost or stolen devices and disks, copied backups, storage accessed outside the application | Someone on the network path reading or changing traffic |
| Typical tools | Full disk, volume or file encryption; application-level encryption with AES-GCM | TLS 1.3 (RFC 9846); TLS 1.2 where still allowed |
| Keys | Long-lived data keys, which can be wrapped by a key-wrapping key in a key manager | Session keys negotiated per connection; certificates authenticate the server |
| Ends when | The data is decrypted to be used, copied or sent | The connection ends at the TLS terminator |
| Does not protect against | An application, user or attacker that can use the key; data copied elsewhere in plaintext | The endpoints themselves; the length (unless padded) and timing of traffic; any hop that is not encrypted |
| Integrity | Only with an authenticated mode such as GCM | Built in: tampering is detected |

## Nonces: the rule that makes AES-GCM safe

AES-GCM is the authenticated mode behind both columns: unless an application profile says otherwise, RFC 9846 requires that "A TLS-compliant application MUST implement the TLS_AES_128_GCM_SHA256 [GCM] cipher suite", and you can use it for files and fields too, as example 1 does. NIST SP 800-38D (November 2007) defines it, and its section 8 sets the rule you must not break:

> The probability that the authenticated encryption function ever will be invoked with the same IV and the same key on two (or more) distinct sets of input data shall be no greater than 2<sup>-32</sup>.

NIST adds that "if even one IV is ever repeated, then the implementation may be vulnerable to the forgery attacks" and that "In practice, this requirement is almost as important as the secrecy of the key."

Three practical consequences, all from SP 800-38D:

- Use 96-bit IVs (nonces): "it is recommended that implementations restrict support to the length of 96 bits".
- For random nonces (SP 800-38D's RBG-based construction), "the length of the random field shall be at least 96 bits".
- With random nonces, "The total number of invocations of the authenticated encryption function shall not exceed 2<sup>32</sup>" per key. Past that, rotate the key.

Decryption checks the tag: if the output is FAIL, "it is certain that at least one of the given inputs (i.e., the ciphertext, the AAD, the IV, or the tag) is not authentic". NIST announced on 6 March 2024 that it will revise SP 800-38D; as of 23 December 2026 the November 2007 version is still the final one listed.

## Example 1: encrypt a file at rest with AES-256-GCM

The script seals a small JSON record with a fresh random 96-bit nonce, binds it to its file name as additional authenticated data (AAD), and then tries to open it after three kinds of change.

```js
// Encrypt a file at rest with AES-256-GCM, then show that tampering is detected.
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const NONCE_BYTES = 12; // 96-bit nonce, the length SP 800-38D recommends
const TAG_BYTES = 16;   // 128-bit authentication tag

// Sealed file layout: nonce (12 bytes) | tag (16 bytes) | ciphertext
function seal(key, plaintext, aad) {
  const nonce = randomBytes(NONCE_BYTES); // fresh random nonce for every encryption
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}

function open(key, sealed, aad) {
  const nonce = sealed.subarray(0, NONCE_BYTES);
  const tag = sealed.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES);
  const ciphertext = sealed.subarray(NONCE_BYTES + TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]); // throws if anything changed
}

// In a real system the key comes from a key manager, never from the same disk as the data.
const key = randomBytes(32);
const aad = Buffer.from("tickets/4711.json"); // binds the ciphertext to its name

const plaintext = Buffer.from(JSON.stringify({ ticket: 4711, email: "ana@example.com" }));
writeFileSync("ticket.enc", seal(key, plaintext, aad));

const onDisk = readFileSync("ticket.enc");
console.log("plaintext bytes:", plaintext.length, "| sealed bytes:", onDisk.length);
console.log("email readable on disk:", onDisk.includes("ana@example.com"));
console.log("decrypted:", open(key, onDisk, aad).toString());

const again = seal(key, plaintext, aad);
console.log("same input, same ciphertext twice:", again.equals(onDisk));

const tampered = Buffer.from(onDisk);
tampered[tampered.length - 1] ^= 0x01; // flip one bit of the ciphertext
for (const [label, k, data, context] of [
  ["flipped bit", key, tampered, aad],
  ["wrong file name", key, onDisk, Buffer.from("tickets/4712.json")],
  ["wrong key", randomBytes(32), onDisk, aad],
]) {
  try {
    open(k, data, context);
    console.log(label + ": opened (should not happen)");
  } catch (err) {
    console.log(label + ": rejected:", err.message);
  }
}
```

Save it as `seal.mjs` and run `node seal.mjs` (Node 24):

```text
plaintext bytes: 41 | sealed bytes: 69
email readable on disk: false
decrypted: {"ticket":4711,"email":"ana@example.com"}
same input, same ciphertext twice: false
flipped bit: rejected: Unsupported state or unable to authenticate data
wrong file name: rejected: Unsupported state or unable to authenticate data
wrong key: rejected: Unsupported state or unable to authenticate data
```

The 28 extra bytes are the nonce and the tag. The same record encrypts differently each time because each call draws a new nonce. And the process that holds `key` reads the email in plain text: at-rest encryption protects the file, not the data from code that can open it.

## Example 2: TLS 1.3 on the wire

This script sends the same message twice through a "tap", a small proxy that keeps a copy of every byte, the way someone on the network path could. First over plain TCP, then over TLS 1.3 with a throwaway self-signed certificate. Everything runs on 127.0.0.1 with OS-picked ports. Create the test certificate first (valid one day, for tests only):

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout key.pem -out cert.pem -days 1 -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost"
```

```js
// Send the same message over plain TCP and over TLS 1.3, through a "tap" that records
// every byte on the wire. Everything runs on 127.0.0.1 with OS-picked ports.
import net from "node:net";
import tls from "node:tls";
import { readFileSync } from "node:fs";
import { once } from "node:events";

const cert = readFileSync("cert.pem");
const key = readFileSync("key.pem");
const message = "email=ana@example.com";

// The tap forwards bytes between client and server and keeps a copy, like someone on the path.
async function startTap(targetPort) {
  const seen = [];
  const tap = net.createServer((client) => {
    const upstream = net.connect(targetPort, "127.0.0.1");
    client.on("data", (b) => { seen.push(b); upstream.write(b); });
    upstream.on("data", (b) => client.write(b));
    client.on("end", () => upstream.end());
    upstream.on("end", () => client.end());
  });
  tap.listen(0, "127.0.0.1");
  await once(tap, "listening");
  return { tap, port: tap.address().port, seen };
}

async function run(label, server, connect) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { tap, port, seen } = await startTap(server.address().port);
  const received = new Promise((resolve) => server.once("message", resolve));
  const socket = await connect(port);
  socket.end(message);
  const atServer = await received;
  const wire = Buffer.concat(seen);
  console.log(`${label}: server read "${atServer}"; tap saw the email: ${wire.includes("ana@example.com")}`);
  tap.close();
  server.close();
}

// 1. Plain TCP: no encryption in transit.
const plain = net.createServer((s) => {
  let data = "";
  s.on("data", (d) => (data += d));
  s.on("end", () => plain.emit("message", data));
});
await run("plain TCP", plain, async (port) => {
  const s = net.connect(port, "127.0.0.1");
  await once(s, "connect");
  return s;
});

// 2. TLS 1.3 with a throwaway self-signed certificate.
const secure = tls.createServer({ key, cert, minVersion: "TLSv1.3" }, (s) => {
  let data = "";
  s.on("data", (d) => (data += d));
  s.on("end", () => secure.emit("message", data));
});
await run("TLS", secure, async (port) => {
  const s = tls.connect({ port, host: "127.0.0.1", servername: "localhost", ca: cert });
  await once(s, "secureConnect");
  console.log(`TLS: ${s.getProtocol()}, ${s.getCipher().name}, certificate trusted: ${s.authorized}`);
  return s;
});

// 3. A client that does not trust the certificate refuses to talk.
const strict = tls.createServer({ key, cert }, (s) => s.end());
strict.listen(0, "127.0.0.1");
await once(strict, "listening");
const untrusting = tls.connect({ port: strict.address().port, host: "127.0.0.1", servername: "localhost" });
const [err] = await once(untrusting, "error");
console.log("client without the certificate:", err.code);
strict.close();
```

Save it as `tls-demo.mjs` next to the two `.pem` files and run `node tls-demo.mjs` (Node 24):

```text
plain TCP: server read "email=ana@example.com"; tap saw the email: true
TLS: TLSv1.3, TLS_AES_256_GCM_SHA384, certificate trusted: true
TLS: server read "email=ana@example.com"; tap saw the email: false
client without the certificate: DEPTH_ZERO_SELF_SIGNED_CERT
```

The tap reads the email over plain TCP and only ciphertext over TLS. In both cases the server reads the email: TLS protected the path, not the endpoint. The last line shows why certificates matter: a client that cannot verify the server refuses to connect, which is what stops a tap from posing as the server. In production the certificate comes from a certificate authority the client trusts; never turn verification off to get past this error.

## Where this applies in an AI application

An application that calls a language model moves and stores data in these places:

- **In transit**: the user's browser to your API, your API to the model provider's API, to the vector store, to tools and MCP servers, and between your own services behind the TLS terminator.
- **At rest**: chat transcripts and prompts in a database, document chunks and their embeddings in a vector store, uploaded files, logs and traces that copy request bodies, and backups of all of these.

A vector store with disk encryption still serves plaintext chunks to anyone who can query it. Encryption narrows who can read data; access control, [data minimisation](/learn/data-protection/data-minimisation-for-llm-apps) and retention limits decide who should.

## Keys decide everything

Encryption moves the problem to the key. Keep data keys away from the data they protect: an attacker who copies a disk image that also holds the key has the plaintext. One design wraps each data key with a key-wrapping key held in a key manager; NIST SP 800-57 Part 1 defines a key-wrapping key as "A symmetric key that is used to provide both confidentiality and integrity protection for other keys." Rotation, cryptoperiods and leak response are covered in [secrets management for AI apps](/learn/data-protection/secrets-management-for-ai-apps).

## What the GDPR says

The <Term id="gdpr">GDPR</Term> names encryption but does not require a particular kind. Article 32(1) asks controllers and processors to "implement appropriate technical and organisational measures to ensure a level of security appropriate to the risk, including inter alia as appropriate: (a) the pseudonymisation and encryption of personal data". Article 32(2) points at risks to <Term id="personal-data">personal data</Term> "transmitted, stored or otherwise processed", which covers both columns of the table above.

Encryption also matters after a breach. Under Article 34(3)(a), telling affected people is not required if the controller had applied measures "that render the personal data unintelligible to any person who is not authorised to access it, such as encryption". In this page's reading, that holds only if the key was not taken too. This is not legal advice; for the wider picture, see [GDPR for AI systems](/learn/data-protection/gdpr-for-ai-systems).

## Which to use when

- **Use both by default** for anything holding personal or confidential data. They cover different attackers.
- **Encryption in transit** on every network hop that carries such data, including internal hops behind a load balancer.
- **Encryption at rest** for every store, backup and log that holds such data. Add application-level encryption (as in example 1) for fields that must stay protected even from people who can read the database, and keep their keys in a separate system.
- **Neither** replaces access control: an over-privileged service reads plaintext through both.

## Further reading

- [NIST SP 800-111, Guide to Storage Encryption Technologies for End User Devices](https://doi.org/10.6028/NIST.SP.800-111) (NIST): section 3.2, protection provided by each type
- [RFC 9846, The Transport Layer Security (TLS) Protocol Version 1.3](https://www.rfc-editor.org/rfc/rfc9846) (RFC Editor): section 1 (properties), 9.1 (mandatory cipher suites); it obsoletes [RFC 8446](https://www.rfc-editor.org/rfc/rfc8446)
- [NIST SP 800-38D, Galois/Counter Mode (GCM) and GMAC](https://doi.org/10.6028/NIST.SP.800-38D) (NIST): section 8, uniqueness requirement on IVs and keys
- [NIST SP 800-52 Rev. 2, TLS guidelines](https://csrc.nist.gov/pubs/sp/800/52/r2/final) (NIST CSRC): with the November 2026 revision plans
- [NIST SP 800-57 Part 1 Rev. 5, Recommendation for Key Management](https://doi.org/10.6028/NIST.SP.800-57pt1r5) (NIST)
- [Regulation (EU) 2016/679, the GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj) (EUR-Lex): Articles 32 and 34
- [Node.js crypto module](https://nodejs.org/api/crypto.html) and [TLS module](https://nodejs.org/api/tls.html) (Node.js docs)
- Related guides: [Secrets management for AI apps](/learn/data-protection/secrets-management-for-ai-apps), [Anonymisation vs pseudonymisation](/learn/data-protection/anonymization-vs-pseudonymization), [GDPR for AI systems](/learn/data-protection/gdpr-for-ai-systems), [Data minimisation for LLM apps](/learn/data-protection/data-minimisation-for-llm-apps)
