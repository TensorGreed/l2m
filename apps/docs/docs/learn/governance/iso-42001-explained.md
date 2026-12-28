---
title: "ISO/IEC 42001 explained: the AI management system"
sidebarTitle: "ISO/IEC 42001 explained"
description: "What ISO/IEC 42001:2023 is, what an AI management system covers, how certification works, the related ISO/IEC AI standards and how it relates to law."
level: intermediate
about: iso-42001
related: [iso-42001, ai-governance, nist-ai-rmf, eu-ai-act]
---

# ISO/IEC 42001 explained

<Term id="iso-42001">ISO/IEC 42001</Term> is the international standard for an AI management system: the policies, roles, processes and reviews an organisation uses to develop, provide or use AI systems responsibly. It sets requirements, so an organisation can claim conformance, and an independent certification body can audit it and issue a certificate. The current edition is ISO/IEC 42001:2023, the first edition, published in December 2023; as of 22 December 2026, ISO's page lists no amendment and no newer edition.

This page describes the standard from ISO's and IEC's public pages. The text itself is sold by ISO and IEC, so for exact clauses and controls, read the standard. For a side-by-side with the NIST framework, see [NIST AI RMF vs ISO/IEC 42001](/learn/governance/nist-ai-rmf-vs-iso-42001).

## The standard in one paragraph

ISO's standard page says that ISO/IEC 42001 "specifies requirements for establishing, implementing, maintaining, and continually improving an Artificial Intelligence Management System (AIMS) within organizations", and that it is "designed for entities providing or utilizing AI-based products or services". It was developed by ISO/IEC JTC 1/SC 42, the joint ISO and IEC committee on artificial intelligence. The page lists it as edition 1, 51 pages, published 2023-12, at stage 60.60, "International Standard published"; its life cycle shows publication on 2023-12-18. The IEC webstore lists the same edition with an empty history, so no amendment or corrigendum there either.

## What an AI management system is

ISO defines an AI management system as "a set of interrelated or interacting elements of an organization intended to establish policies and objectives, as well as processes to achieve those objectives, in relation to the responsible development, provision or use of AI systems."

In plainer terms, it is the way an organisation runs its AI work, not a property of one model. ISO's guide "ISO/IEC 42001 explained" says that in practice an AI management system helps organisations:

- "define responsibilities for AI use"
- "identify and assess AI-related risks"
- "ensure transparency and accountability"
- "manage data quality and system performance"
- "address ethical, legal and societal concerns"
- "monitor AI systems throughout their lifecycle"

The standard is for "organizations of any size involved in developing, providing, or using AI-based products or services", across all industries, including "public sector agencies as well as companies or non-profits" (ISO's FAQ). ISO's guide adds organisations that "manage AI systems provided by third parties". So a company that builds an assistant on a hosted model can use it too: it provides and uses an AI system.

## What it requires, at a glance

ISO does not publish the clauses for free, but its guide lists the areas the requirements cover:

- leadership and organisational context
- AI policy and objectives
- risk management for AI systems
- data governance and system lifecycle controls
- transparency and information provision
- performance evaluation and monitoring
- continual improvement

ISO's page "AI management systems: What businesses need to know" says the standard is built around "a 'Plan-Do-Check-Act' process of establishing, implementing, maintaining and continually improving artificial intelligence". Read against that cycle, the areas fall into place roughly like this. The grouping is this page's reading, not a table from the standard:

| Phase | What it means for an AI team | Areas from ISO's list |
|---|---|---|
| Plan | Decide which AI systems you have, who owns them, what the policy and objectives are, and what could go wrong | Context, leadership, AI policy and objectives, risk management |
| Do | Run the systems under controls: data rules, release steps, information for users | Data governance and lifecycle controls, transparency |
| Check | Measure whether the systems and the controls work | Performance evaluation and monitoring |
| Act | Fix what the checks found and adjust the system | Continual improvement |

The standard also covers impact assessment. The crosswalk that NIST lists, provided by Microsoft against the final draft of the standard (see the [comparison page](/learn/governance/nist-ai-rmf-vs-iso-42001)), maps to clauses titled "AI risk assessment", "AI risk treatment" and "AI system impact assessment". ISO publishes separate guidance for that last step, ISO/IEC 42005 (below).

## Same structure as other ISO management systems

ISO's list of management system standards marks ISO/IEC 42001:2023 as **Type A**, which "contains requirements against which an organization can claim conformance", and as **HS**, the Harmonized Structure. Standards marked HS "have the same structure and contain many of the same terms and definitions", which ISO says is "particularly useful for those organizations that choose to operate a single (sometimes called 'integrated') management system". ISO/IEC 27001:2022, the information security standard, and ISO 9001:2026, for quality, are on the same list.

For an organisation that already holds an ISO/IEC 27001 certificate, this means one integrated management system can meet the requirements of both standards, as ISO's list notes. ISO sells ISO/IEC 42001 and ISO/IEC 27001 as a package.

## Certification

Certification is optional. ISO's guide says: "Certification for ISO/IEC 42001 is voluntary." ISO's management system pages add that "certification to management system standards is not a requirement" and that "ISO does not perform certification". ISO's guide adds that certificates come from "independent certification bodies, which may be accredited by national accreditation bodies".

Two standards govern the certifiers, not the certified:

- **ISO/IEC 17021-1:2015** "contains principles and requirements for the competence, consistency and impartiality of bodies providing audit and certification of all types of management systems".
- **ISO/IEC 42006:2025**, published July 2025, "sets out the additional requirements for bodies that audit and certify artificial intelligence management systems (AIMS) according to ISO/IEC 42001". ISO says it "builds on ISO/IEC 17021-1" and "supplements" it rather than replacing it.

ISO 19011:2026 gives general guidance on auditing management systems, internal or external. Only a Type A document can be certified against; ISO's list says "Type B MSS cannot be certified against."

## The family of ISO/IEC AI standards

ISO/IEC 42001 sits in a set of standards from the same committee. Its role, in ISO's words, is to provide "the management system foundation that can be supported by other standards".

| Standard | What it is, per ISO | Published |
|---|---|---|
| ISO/IEC 22989:2022 | Terminology and concepts for AI | 2022-07 |
| ISO/IEC 23053:2022 | A framework for describing a generic AI system using machine learning | 2022-06 |
| ISO/IEC 23894:2023 | Guidance on AI-related risk management | 2023-02 |
| ISO/IEC 42001:2023 | AI management system requirements | 2023-12 |
| ISO/IEC 42005:2025 | Guidance for AI system impact assessments | 2025-05 |
| ISO/IEC 42006:2025 | Requirements for bodies that audit and certify AI management systems | 2025-07 |
| ISO/IEC 38507 | AI governance, as ISO's 42005 page names it | |

ISO/IEC 42005 "provides guidance for organisations conducting AI system impact assessments", on how AI systems and their foreseeable applications "may affect individuals, groups, or society at large", and, per ISO's page, the standard recommends doing them "throughout the AI system lifecycle". It gives guidance, not requirements.

## A concrete example

Take a company with three AI uses: a support assistant on a hosted model, a CV-ranking feature it sells to recruiters, and an internal tool that drafts contract summaries. ISO's guide suggests practical first steps "even before full implementation":

1. "identifying where AI systems are used": the three systems above go on a register.
2. "defining roles and responsibilities for AI oversight": each system gets an owner, and someone approves changes to prompts, models and tools.
3. "assessing risks associated with AI systems": wrong answers for the assistant, unfair rankings for the CV feature, confidential clauses leaking from the contract tool.
4. "documenting policies for AI use and data governance": which data may reach which model, and how long logs are kept.
5. "monitoring AI performance and impacts": tests before each release and checks of live results.
6. "planning corrective actions and improvements": what happens after a failed check or an incident.

None of this needs a certificate. Certification adds an external audit of whether those processes exist and run as documented. The tests themselves stay engineering work: see [Agent evals](/learn/testing/agent-evals) and [Audit trails for AI agents](/learn/operations/audit-trails-for-agents).

## ISO/IEC 42001 and the law

ISO's guide is direct: "The standard does not replace laws or regulations. Instead, it provides a management framework that helps organizations meet compliance obligations more effectively."

For the <Term id="eu-ai-act">EU AI Act</Term>, the legal effect comes from harmonised standards. Article 40(1) presumes conformity for high-risk systems or general-purpose AI models that conform to "harmonised standards or parts thereof the references of which have been published in the Official Journal of the European Union". ISO's pages for ISO/IEC 42001 do not claim that status. In this page's reading, a 42001 certificate can help show organised risk management, documentation and monitoring, the kind of work the Act asks for in [its high-risk requirements](/learn/governance/eu-ai-act-high-risk-requirements), but it does not by itself show that a system meets them.

## Further reading

- [ISO/IEC 42001:2023, AI management systems](https://www.iso.org/standard/42001) (ISO): abstract, FAQ, edition and life cycle
- [ISO/IEC 42001 explained](https://www.iso.org/insights/iso-42001-explained) (ISO): requirement areas, certification and first steps
- [AI management systems: What businesses need to know](https://www.iso.org/artificial-intelligence/ai-management-systems) (ISO): the Plan-Do-Check-Act approach
- [Management system standards](https://www.iso.org/management-system-standards.html) and [the list of management system standards](https://www.iso.org/management-system-standards-list.html) (ISO): Harmonized Structure, Type A and Type B
- [ISO/IEC 42001:2023 in the IEC webstore](https://webstore.iec.ch/en/publication/90574) (IEC)
- [ISO/IEC 42005:2025, AI system impact assessment](https://www.iso.org/standard/42005) and [ISO/IEC 42006:2025, audit and certification bodies](https://www.iso.org/standard/42006) (ISO)
- [ISO/IEC 23894:2023, guidance on AI risk management](https://www.iso.org/standard/77304.html) (ISO)
- [Regulation (EU) 2024/1689, the Artificial Intelligence Act](https://eur-lex.europa.eu/eli/reg/2024/1689/oj) (EUR-Lex): Article 40
- Related guides: [ISO/IEC 42001 vs ISO/IEC 27001](/learn/governance/iso-42001-vs-iso-27001), [NIST AI RMF vs ISO/IEC 42001](/learn/governance/nist-ai-rmf-vs-iso-42001), [NIST AI RMF: Govern, Map, Measure, Manage](/learn/governance/nist-ai-rmf-explained), [What is AI governance?](/learn/governance/what-is-ai-governance), [Audit trails for AI agents](/learn/operations/audit-trails-for-agents)
