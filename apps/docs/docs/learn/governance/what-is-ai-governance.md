---
title: "What is AI governance? Parts, roles and an example"
sidebarTitle: "What is AI governance?"
description: "AI governance is the policies, roles, inventory, risk checks, controls and records around an organisation's AI. How laws, NIST and ISO fit, and an example."
level: beginner
about: ai-governance
related: [ai-governance, eu-ai-act, nist-ai-rmf, iso-42001, audit-log, human-in-the-loop]
---

# What is AI governance?

<Term id="ai-governance">AI governance</Term> is the set of policies, roles, processes and records an organisation uses to decide which AI systems it builds or uses, who answers for each one, which risks are acceptable, and how it proves later what it did. It is not one tool or one team. It is the management layer around AI: an inventory of systems, a risk assessment for each, controls that match the risk, monitoring once a system is live, and records that show all of this happened.

## A working definition

The public frameworks describe governance in similar terms.

- The <Term id="nist-ai-rmf">NIST AI Risk Management Framework</Term> (NIST AI 100-1) calls its Govern function "a cross-cutting function that is infused throughout AI risk management and enables the other functions of the process". Govern "cultivates and implements a culture of risk management" and "outlines processes, documents, and organizational schemes that anticipate, identify, and manage the risks a system can pose".
- ISO describes <Term id="iso-42001">ISO/IEC 42001</Term> as a standard that "specifies requirements for establishing, implementing, maintaining, and continually improving an Artificial Intelligence Management System (AIMS) within organizations". Implementing it "means putting in place policies and procedures for the sound governance of an organization in relation to AI, using the Plan‐Do‐Check‐Act methodology."
- The OECD AI Principles, a Recommendation of the OECD Council adopted on 22 May 2019 and revised on 8 November 2023 and 3 May 2024, include an accountability principle: "AI actors should be accountable for the proper functioning of AI systems and for the respect of the above principles, based on their roles, the context, and consistent with the state of the art."

Put together: governance assigns accountability, sets the rules, and keeps the evidence. Risk management, testing and security are activities inside it.

## The parts

Each part below maps to something the frameworks ask for. The NIST references are categories and subcategories of the Govern function.

| Part | What it is | Where it shows up |
|---|---|---|
| Policies | Written rules: which uses are allowed, which need review, which are banned | NIST GOVERN 1 (policies, processes, procedures and practices) |
| Roles and accountability | A named owner per system, who may approve a launch, who reviews | NIST GOVERN 2 (accountability structures); GOVERN 2.3 puts decisions about AI risk with executive leadership |
| Inventory | A register of every AI system in use or development | NIST GOVERN 1.6: "Mechanisms are in place to inventory AI systems" |
| Risk assessment | For each system: what it is for, who it affects, what can go wrong, how bad | NIST Map and Measure; in the EU, classification under the AI Act |
| Controls | Measures that match the risk: human approval, testing before release, access limits, disclosure to users | NIST Manage; ISO/IEC 42001 risk treatment |
| Monitoring | Checking live systems, collecting incidents and feedback, scheduled reviews | NIST MANAGE 4.1 (post-deployment monitoring plans), GOVERN 1.5 (periodic review of the risk management process), GOVERN 5 (feedback) |
| Records | Evidence that the above happened: assessments, approvals, logs, review minutes | NIST GOVERN 4.2 (teams document risks and impacts); ISO/IEC 42001 audits |

Two further NIST categories are worth knowing. GOVERN 6 covers risks from third-party software and data, which can include a hosted model that an AI system calls. GOVERN 1.7 covers retiring systems "safely and in a manner that does not increase risks".

## Laws, frameworks and standards: how they fit

Three kinds of document get mixed up in this area. They do different jobs. (This is an overview, not legal advice.)

| Kind | Example | Binding? | What it gives you |
|---|---|---|---|
| Law | <Term id="eu-ai-act">EU AI Act</Term>, Regulation (EU) 2024/1689 | Yes, for those in scope | Duties tied to risk level and role, with dates and penalties |
| Framework | NIST AI RMF 1.0 (NIST AI 100-1) | No; NIST calls it voluntary | A vocabulary and a set of outcomes to aim for |
| Standard | ISO/IEC 42001:2023 | No, unless a contract requires it; can be certified | Requirements for a management system an auditor can check |

The law says what must happen for certain systems. The EU AI Act, for example, sorts systems into [risk levels](/learn/governance/eu-ai-act-risk-levels) and gives different duties to the [provider and the deployer](/learn/governance/eu-ai-act-provider-vs-deployer). A framework helps you think through the risks. A standard gives you a management system you can be audited against. Following a framework or a standard does not by itself show that a system meets the law, but the work overlaps: an inventory, risk assessments, oversight and logs serve all three. For how the two voluntary documents differ, see [NIST AI RMF vs ISO/IEC 42001](/learn/governance/nist-ai-rmf-vs-iso-42001).

## Example: one register entry and a review checklist

The smallest useful piece of governance is a register with one row per AI system. Here is an entry for a CV-ranking tool an employer buys from a vendor:

| Field | Value |
|---|---|
| ID | AI-002 |
| Name | CV ranking |
| Owner | HR Director |
| Purpose | Rank job applicants for recruiters |
| Role under the EU AI Act | Deployer (the vendor is the provider) |
| Risk tier | High (Annex III point 4(a): recruitment or selection) |
| Controls | Audit log |
| Next review | 2026-11-30 |

A review of that entry asks a fixed set of questions:

1. Is the purpose still the one written down? A new use can change the risk tier.
2. Is there a named owner who still holds that role?
3. Does every control in the list exist and work? Who checked, and when?
4. For a high-risk system: is a person assigned to oversee it, with the competence and authority to do so? (For deployers of high-risk systems, Article 26(2) of the AI Act requires this.)
5. Were there incidents or complaints since the last review?
6. Is the record of this review stored where an auditor can find it?

A register can also be checked by a script. This one flags missing fields, overdue reviews and high-risk entries without an oversight control:

```js
// A tiny AI register check: every entry must name an owner, a purpose,
// a risk tier, a review date and the controls it relies on.

const REQUIRED = ["id", "name", "owner", "purpose", "riskTier", "role", "nextReview", "controls"];
const TIERS = ["prohibited", "high", "transparency", "minimal"];

function check(entry, today) {
  const problems = REQUIRED.filter((k) => entry[k] === undefined || entry[k] === "")
    .map((k) => `missing ${k}`);
  if (entry.riskTier && !TIERS.includes(entry.riskTier)) problems.push(`unknown riskTier "${entry.riskTier}"`);
  if (entry.riskTier === "prohibited") problems.push("prohibited use: must not run");
  if (entry.riskTier === "high" && !(entry.controls ?? []).includes("human-oversight")) {
    problems.push("high risk without a human-oversight control");
  }
  if (entry.nextReview && entry.nextReview < today) problems.push(`review overdue since ${entry.nextReview}`);
  return problems;
}

const register = [
  { id: "AI-001", name: "Support assistant", owner: "Head of Support",
    purpose: "Answer product questions from customers", riskTier: "transparency",
    role: "deployer", nextReview: "2027-03-01", controls: ["ai-disclosure", "audit-log"] },
  { id: "AI-002", name: "CV ranking", owner: "HR Director",
    purpose: "Rank job applicants for recruiters", riskTier: "high",
    role: "deployer", nextReview: "2026-11-30", controls: ["audit-log"] },
  { id: "AI-003", name: "Invoice extraction", purpose: "Read supplier invoices",
    riskTier: "minimal", role: "provider", nextReview: "2027-06-01", controls: [] },
];

const today = "2026-12-14";
for (const entry of register) {
  const problems = check(entry, today);
  console.log(`${entry.id} ${entry.name}: ${problems.length ? problems.join("; ") : "ok"}`);
}
```

Save it as `inventory.mjs` and run `node inventory.mjs`:

```text
AI-001 Support assistant: ok
AI-002 CV ranking: high risk without a human-oversight control; review overdue since 2026-11-30
AI-003 Invoice extraction: missing owner
```

The script only checks that the register is complete and current. Whether the risk tier is right is a judgement a person makes and records.

## Where engineering meets governance

Two governance needs land directly on the system's design. The first is records: an [audit trail for agents](/learn/operations/audit-trails-for-agents) captures inputs, tool calls, approvals and versions, which is the evidence a review or an auditor asks for. The second is oversight: [human-in-the-loop approvals](/learn/agents/human-in-the-loop) let a person stop or change a step before it takes effect.

## In L2M

L2M, a self-hosted workflow builder and agent runtime, provides two of the records above. An <Term id="approval-gate">Approval Gate</Term> node pauses a run until an approver, named by role or by user, decides; the node has `approved`, `rejected` and `timed_out` outputs. Approval requests and decisions are written to the <Term id="audit-log">audit log</Term>, which is hash-chained: each entry's hash covers the previous entry's hash, and admins can check the chain with `GET /api/audit-log/verify-chain`.

## Further reading

- [NIST AI 100-1, AI RMF 1.0](https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.100-1.pdf) (NIST): section 5.1 and Table 1, the Govern function
- [ISO/IEC 42001:2023, AI management systems](https://www.iso.org/standard/42001) (ISO)
- [Recommendation of the Council on Artificial Intelligence, OECD/LEGAL/0449](https://legalinstruments.oecd.org/en/instruments/OECD-LEGAL-0449) (OECD Legal Instruments): the AI Principles and their revision history
- [OECD AI Principles](https://oecd.ai/en/ai-principles) (OECD.AI)
- [Regulation (EU) 2024/1689, the Artificial Intelligence Act](https://eur-lex.europa.eu/eli/reg/2024/1689/oj) (EUR-Lex)
- Related guides: [EU AI Act risk categories](/learn/governance/eu-ai-act-risk-levels), [EU AI Act: provider vs deployer](/learn/governance/eu-ai-act-provider-vs-deployer), [NIST AI RMF vs ISO/IEC 42001](/learn/governance/nist-ai-rmf-vs-iso-42001), [Audit trails for AI agents](/learn/operations/audit-trails-for-agents), [Human in the loop](/learn/agents/human-in-the-loop)
