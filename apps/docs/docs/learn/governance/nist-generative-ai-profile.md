---
title: "NIST AI 600-1: the Generative AI Profile explained"
sidebarTitle: "NIST Generative AI Profile"
description: "What NIST AI 600-1 is: the 12 generative AI risks it names, how its suggested actions map to Govern, Map, Measure and Manage, and its status in late 2026."
level: intermediate
about: nist-ai-rmf
related: [nist-ai-rmf, generative-ai, hallucination, ai-governance]
---

# NIST AI 600-1: the Generative AI Profile

NIST AI 600-1, *Artificial Intelligence Risk Management Framework: Generative Artificial Intelligence Profile*, is a free, voluntary companion to the <Term id="nist-ai-rmf">NIST AI RMF</Term> that applies the framework to <Term id="generative-ai">generative AI</Term>. Published by NIST on 26 July 2024, it names 12 risks that are "unique to or exacerbated by" generative AI, from confabulation to value chain issues, and lists suggested actions for each, filed under the AI RMF's Govern, Map, Measure and Manage subcategories. By this page's count, that is 213 suggested actions under 49 subcategories. As of 23 December 2026 it is still the current edition: NIST lists no revision.

This page explains what the profile contains and how to use it. For the framework underneath it, read [NIST AI RMF explained](/learn/governance/nist-ai-rmf-explained) first. This is not legal advice.

## What a profile is

A profile, in NIST's words, "is an implementation of the AI RMF functions, categories, and subcategories for a specific setting, application, or technology – in this case, Generative AI (GAI)". AI 600-1 is a **cross-sectoral** profile: it covers risks of models and applications "that can be used across use cases or sectors", such as "the use of large language models (LLMs), cloud-based services, or acquisition".

It does not replace the framework. Section 3 says the actions in the AI RMF 1.0 and its Playbook "are already applicable for managing GAI risks", and the profile adds actions on top.

The profile also sets a scope on evidence. It "focuses on risks for which there is an existing empirical evidence base at the time this profile was written"; speculative risks of more advanced future systems "are not considered".

## The 12 risks

Section 2 lists the risks and gives each a subsection (2.1 to 2.12). The names below are the list's own; the short descriptions quote or condense NIST's.

| # | Risk | What NIST means |
|---|---|---|
| 1 | CBRN Information or Capabilities | "Eased access to or synthesis of materially nefarious information or design capabilities" for chemical, biological, radiological or nuclear weapons or other dangerous materials or agents |
| 2 | Confabulation | "The production of confidently stated but erroneous or false content (known colloquially as 'hallucinations' or 'fabrications')" |
| 3 | Dangerous, Violent, or Hateful Content | Easier production of violent, inciting or threatening content, and of recommendations for self-harm or illegal activities |
| 4 | Data Privacy | "Impacts due to leakage and unauthorized use, disclosure, or de-anonymization" of personal or sensitive data |
| 5 | Environmental Impacts | Effects of "high compute resource utilization in training or operating GAI models" |
| 6 | Harmful Bias or Homogenization | Amplified biases, performance gaps between groups or languages, and "undesired homogeneity" of outputs |
| 7 | Human-AI Configuration | Interactions that lead to inappropriately anthropomorphising the system, "automation bias, over-reliance, or emotional entanglement" |
| 8 | Information Integrity | Lowered barriers to content that blurs fact and opinion, or to "large-scale dis- and mis-information campaigns" |
| 9 | Information Security | "Lowered barriers for offensive cyber capabilities" and an "increased attack surface" |
| 10 | Intellectual Property | Easier production or replication of allegedly copyrighted, trademarked or licensed content without authorization, and exposure of trade secrets |
| 11 | Obscene, Degrading, and/or Abusive Content | Easier production of abusive imagery, including synthetic CSAM and non-consensual intimate images |
| 12 | Value Chain and Component Integration | "Non-transparent or untraceable integration of upstream third-party components", including improperly obtained or uncleaned data and improper supplier vetting |

Two details help when you read the tables later. The subsection heading and the action tags spell risk 6 "Harmful Bias and Homogenization". And each risk subsection ends with the AI RMF trustworthiness characteristics it maps to; Confabulation, for example, maps to "Fair with Harmful Bias Managed, Safe, Valid and Reliable, Explainable and Interpretable".

Confabulation matters to any application that answers from a language model. NIST explains that confabulations "are a natural result of the way generative models are designed", and warns that outputs "may also include confabulated logic or citations that purport to justify or explain the system's answer". A footnote notes that some commenters find "hallucination" and "fabrication" anthropomorphising. See [how to reduce LLM hallucinations](/learn/effective-ai/reduce-llm-hallucinations) for the engineering side.

Information Security names <Term id="prompt-injection">prompt injection</Term> and data poisoning as attacks on generative AI itself. Indirect prompt injection, NIST says, occurs "when adversaries remotely (i.e., without a direct interface) exploit LLM-integrated applications by injecting prompts into data likely to be retrieved".

A footnote offers one optional grouping, derived in part from the UK's International Scientific Report on the Safety of Advanced AI: technical or model risks, misuse by humans, and ecosystem or societal risks. Data Privacy appears in all three.

## The suggested actions

Section 3 is a set of tables, one per AI RMF subcategory. Each row has an **Action ID**, the **Suggested Action**, and the **GAI Risks** it addresses; each table ends with the relevant **AI Actor Tasks**. The ids encode the function and subcategory: "GV-1.1-001 corresponds to the first suggested action for Govern 1.1", with GV for Govern, MP for Map, MS for Measure and MG for Manage.

NIST does not print totals, so this page counted the ids in the PDF:

| Function | Subcategories with actions | Suggested actions |
|---|---|---|
| Govern | 15 | 59 |
| Map | 9 | 39 |
| Measure | 16 | 72 |
| Manage | 9 | 43 |
| **Total** | **49** | **213** |

One id in the GOVERN 4.3 table is printed as "GV4.3--001"; the count includes it. If you build a tracker from the PDF, expect small typos like that.

Two caveats from the profile itself. "Not every subcategory of the AI RMF is included in this document", because the work focused on four primary considerations (below). And "Not every suggested action applies to every AI Actor": actions relevant to developers "may not be relevant to GAI deployers". Applicability is the organisation's call.

## The four primary considerations

The NIST Generative AI Public Working Group focused on four themes, set out in Appendix A, and the actions "primarily address these considerations":

- **Governance**: applying existing governance to generative AI, including third-party models, with tools such as "acquisition and procurement due diligence, requests for software bills of materials (SBOMs), application of service level agreements (SLAs)".
- **Pre-deployment testing**: test, evaluation, verification and validation, with a frank note that current approaches "may be inadequate, non-systematically applied, or fail to reflect or mismatched to deployment contexts". Appendix A also covers structured public feedback such as field testing and AI red-teaming.
- **Content provenance**: tracking "the origin and history of content", with techniques such as watermarking, metadata recording and digital fingerprinting.
- **Incident disclosure**: logging, recording and sharing incidents. NIST notes that "Formal channels do not currently exist to report and document AI incidents."

## Worked example: a help-centre assistant

A team runs an assistant that answers customer questions from the company's help-centre articles using a hosted model. It picks the risks that apply to this system: confabulation (wrong answers stated confidently), data privacy (customer details in chats), value chain (a third-party model it does not control) and harmful bias (answers that differ by language). The script filters a sample of eight real actions from the profile by those risks and groups them by function.

```js
// Pick the NIST AI 600-1 suggested actions that match the risks you chose for one system.
// Action ids and risk tags are from the tables in Section 3 of NIST AI 600-1; wording shortened.
// This is a sample of 8 of the profile's actions, not the full set.

const actions = [
  { id: "GV-1.6-001", text: "Add GAI systems to the AI system inventory", risks: ["Information Security"] },
  { id: "GV-1.6-003", text: "Record data provenance, known issues and underlying models in inventory entries",
    risks: ["Data Privacy", "Human-AI Configuration", "Information Integrity", "Intellectual Property",
      "Value Chain and Component Integration"] },
  { id: "MP-4.1-007", text: "Re-evaluate models fine-tuned on top of third-party models",
    risks: ["Value Chain and Component Integration"] },
  { id: "MS-2.5-001", text: "Do not extrapolate performance from narrow, anecdotal assessments",
    risks: ["Human-AI Configuration", "Confabulation"] },
  { id: "MS-2.5-003", text: "Review and verify sources and citations in outputs", risks: ["Confabulation"] },
  { id: "MS-2.7-009", text: "Regularly verify that security measures remain effective", risks: ["Information Security"] },
  { id: "MG-3.2-002", text: "Document how pre-trained models were adapted (fine-tuning, RAG)",
    risks: ["Information Integrity", "Data Privacy"] },
  { id: "MG-4.3-002", text: "Record and track reported errors, near-misses and negative impacts",
    risks: ["Confabulation", "Information Integrity"] },
];

const functions = { GV: "Govern", MP: "Map", MS: "Measure", MG: "Manage" };

// A support assistant that answers from the company's help-centre articles with a hosted model.
const chosen = ["Confabulation", "Data Privacy", "Value Chain and Component Integration",
  "Harmful Bias and Homogenization"];

const picked = actions.filter((a) => a.risks.some((r) => chosen.includes(r)));
for (const [prefix, name] of Object.entries(functions)) {
  const rows = picked.filter((a) => a.id.startsWith(prefix));
  console.log(`${name} (${rows.length})`);
  for (const a of rows) console.log(`  ${a.id}  ${a.text}`);
}

console.log("Coverage in this sample:");
for (const risk of chosen) {
  const ids = picked.filter((a) => a.risks.includes(risk)).map((a) => a.id);
  console.log(`  ${risk}: ${ids.length ? ids.join(", ") : "none, check the full tables"}`);
}
```

Save it as `slice.mjs` and run `node slice.mjs`:

```text
Govern (1)
  GV-1.6-003  Record data provenance, known issues and underlying models in inventory entries
Map (1)
  MP-4.1-007  Re-evaluate models fine-tuned on top of third-party models
Measure (2)
  MS-2.5-001  Do not extrapolate performance from narrow, anecdotal assessments
  MS-2.5-003  Review and verify sources and citations in outputs
Manage (2)
  MG-3.2-002  Document how pre-trained models were adapted (fine-tuning, RAG)
  MG-4.3-002  Record and track reported errors, near-misses and negative impacts
Coverage in this sample:
  Confabulation: MS-2.5-001, MS-2.5-003, MG-4.3-002
  Data Privacy: GV-1.6-003, MG-3.2-002
  Value Chain and Component Integration: GV-1.6-003, MP-4.1-007
  Harmful Bias and Homogenization: none, check the full tables
```

The gap on the last line is a property of the sample, not of the profile: the full tables tag other actions with that risk, such as MP-4.1-005 and MG-3.2-001. In practice you load all 213 rows (NIST publishes the profile as a PDF, so you transcribe them), keep the ones you will act on, and record an owner and evidence for each. MS-2.5-003, for example, becomes a release check that every cited help-centre article exists and supports the answer; MG-4.3-002 becomes a place where wrong answers reported by customers are logged and reviewed. [Agent evals](/learn/testing/agent-evals) and [audit trails for AI agents](/learn/operations/audit-trails-for-agents) cover the engineering for both.

## Status as of 23 December 2026

- **Voluntary.** The AI RMF is "intended for voluntary use", and Appendix A calls the primary considerations "relevant for voluntary use by any organization designing, developing, and using GAI".
- **Its executive order is gone, the document is not.** The profile was developed under Section 4.1(a)(i)(A) of Executive Order 14110. Executive Order 14148 of 20 January 2025 revoked EO 14110. NIST still publishes AI 600-1, and the NIST AI Resource Center, now titled the NIST SI Resource Center, still links it ("View the Generative AI Profile").
- **The framework is being revised.** On 9 December 2026 NIST released a draft of version 2.0, renamed the Super Intelligence Risk Management Framework (SI RMF 2.0), with comments due by 8 February 2027. The draft does not mention AI 600-1. NIST says it "plans to revise several of those resources once a final version of the SI RMF is released"; the list it gives names the Playbook, Roadmap, Crosswalk and Perspectives, not the profile.
- **The profile itself expects updates.** "Future revisions of this profile will include additional AI RMF subcategories, risks, and suggested actions".

Other NIST documents on generative AI from 2024 include SP 800-218A (July 2024), secure software development practices for generative AI and dual-use foundation models, and NIST AI 100-4 (20 November 2024), *Reducing Risks Posed by Synthetic Content*.

## The profile and the law

AI 600-1 is guidance, not regulation. Following it does not by itself show that a system meets a law such as the <Term id="eu-ai-act">EU AI Act</Term>, though the work overlaps with what that Act asks of providers of [general-purpose AI models](/learn/governance/eu-ai-act-gpai-obligations): technical documentation (with an exception for some open-source models), and testing and incident reporting for models with systemic risk. To run the profile's actions inside a certifiable management system, see [ISO/IEC 42001 explained](/learn/governance/iso-42001-explained).

## Further reading

- [NIST AI 600-1, Generative Artificial Intelligence Profile](https://doi.org/10.6028/NIST.AI.600-1) (NIST): Section 2 (risks), Section 3 (suggested actions), Appendix A (primary considerations)
- [NIST AI 600-1 publication page](https://www.nist.gov/publications/artificial-intelligence-risk-management-framework-generative-artificial-intelligence) (NIST)
- [AI Risk Management Framework](https://www.nist.gov/itl/ai-risk-management-framework) (NIST): the framework page, with the SI RMF 2.0 draft notice
- [NIST AI Resource Center](https://airc.nist.gov/) (NIST): profiles, Playbook and crosswalks
- [NIST SP 800-218A](https://csrc.nist.gov/pubs/sp/800/218/a/final) (NIST CSRC): secure software development practices for generative AI
- [Executive Order 14148, Initial Rescissions of Harmful Executive Orders and Actions](https://www.federalregister.gov/documents/2025/01/28/2025-01901/initial-rescissions-of-harmful-executive-orders-and-actions) (Federal Register): Section 2(ggg)
- Related guides: [NIST AI RMF explained](/learn/governance/nist-ai-rmf-explained), [NIST AI RMF vs ISO/IEC 42001](/learn/governance/nist-ai-rmf-vs-iso-42001), [What is AI governance?](/learn/governance/what-is-ai-governance), [How to reduce LLM hallucinations](/learn/effective-ai/reduce-llm-hallucinations)
