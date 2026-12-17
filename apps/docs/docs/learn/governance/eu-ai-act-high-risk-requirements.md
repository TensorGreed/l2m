---
title: "EU AI Act high-risk requirements: Articles 8 to 15"
sidebarTitle: "High-risk requirements"
description: "What the EU AI Act asks of a high-risk AI system: risk management, data, documentation, logs, transparency, oversight, accuracy, then conformity and dates."
level: intermediate
about: high-risk-ai-system
related: [high-risk-ai-system, eu-ai-act, provider-ai-act, deployer, human-in-the-loop, audit-log]
---

# EU AI Act high-risk requirements

A <Term id="high-risk-ai-system">high-risk AI system</Term> under the <Term id="eu-ai-act">EU AI Act</Term> must meet seven requirements in Chapter III, Section 2 (Articles 8 to 15): a risk management system, data governance, technical documentation, automatic logs, transparency to deployers, human oversight, and accuracy, robustness and cybersecurity. The <Term id="provider-ai-act">provider</Term> must ensure the system complies (Article 16(a)) and show it through a quality management system, a conformity assessment, a declaration of conformity, CE marking and, for most Annex III systems, registration in an EU database. As amended by Regulation (EU) 2026/1744, Chapter III, Sections 1 to 3 apply from 2 December 2027 for Annex III systems and from 2 August 2028 for Annex I products.

This page explains what the articles say. It is not legal advice.

## First: is the system high-risk?

Article 6 has two routes in. Under Article 6(1), a system is high-risk when it is a safety component of a product, or is itself a product, covered by the EU laws listed in Annex I, and that product needs a third-party conformity assessment. Under Article 6(2), "AI systems referred to in Annex III shall be considered to be high-risk": systems used in recruitment, credit scoring, education and the other listed uses. [EU AI Act risk categories](/learn/governance/eu-ai-act-risk-levels) walks through both lists.

Article 6(3) can take an Annex III system out. It is not high-risk where it "does not pose a significant risk of harm to the health, safety or fundamental rights of natural persons", and one of four conditions applies: it performs a narrow procedural task, improves the result of a completed human activity, detects decision-making patterns or deviations without being meant to replace or influence a completed human assessment without proper human review, or performs a preparatory task. The exit is closed when the system "performs profiling of natural persons": then it is "always" high-risk. A provider that relies on Article 6(3) must document its assessment before placing the system on the market or putting it into service (Article 6(4)) and register it (Article 49(2)).

Regulation (EU) 2026/1744 also inserted Article 6(1a) to (1c), which clarify what counts as a safety component on the Annex I route.

## The seven requirements

Article 8(1) says high-risk systems "shall comply with the requirements laid down in this Section, taking into account their intended purpose as well as the generally acknowledged state of the art".

| Article | Requirement | What it asks for, in short |
|---|---|---|
| 9 | Risk management system | A documented process over the whole lifecycle: identify, estimate and evaluate risks, adopt measures, test |
| 10 | Data and data governance | Practices for training, validation and testing data; data that is relevant, representative and as error-free as possible |
| 11 | Technical documentation | Documentation with at least the Annex IV elements, drawn up before launch and kept up to date |
| 12 | Record-keeping | Automatic logging of events over the system's lifetime |
| 13 | Transparency to deployers | Operation transparent enough to interpret outputs, and instructions for use |
| 14 | Human oversight | Design that lets people oversee the system, override it and stop it |
| 15 | Accuracy, robustness, cybersecurity | Appropriate levels of each, declared accuracy metrics, resilience to errors and attacks |

### Article 9: risk management

The risk management system is "a continuous iterative process planned and run throughout the entire lifecycle of a high-risk AI system, requiring regular systematic review and updating" (Article 9(2)). Its steps are to identify and analyse known and reasonably foreseeable risks, estimate and evaluate risks including under "reasonably foreseeable misuse", evaluate risks from post-market monitoring data, and adopt targeted measures. Residual risk must be "judged to be acceptable" (Article 9(5)). Testing happens "in any event, prior to their being placed on the market or put into service", against "prior defined metrics and probabilistic thresholds" (Article 9(8)).

### Article 10: data and data governance

Where a system is trained on data, the training, validation and testing sets need governance practices covering in particular design choices, data collection and origin, preparation such as labelling and cleaning, and "examination in view of possible biases" (Article 10(2)). The sets must be "relevant, sufficiently representative, and to the best extent possible, free of errors and complete in view of the intended purpose" (Article 10(3)). For systems not trained on data, these rules apply to the testing sets only (Article 10(6)).

The original Article 10(5) let providers process special categories of personal data to detect and correct bias. Regulation (EU) 2026/1744 deleted it and moved a revised version into a new Article 4a.

### Article 11: technical documentation

The documentation is "drawn up before that system is placed on the market or put into service" and kept up to date, so that authorities and notified bodies can assess compliance. It contains at least the elements in Annex IV. As amended, SMEs, including start-ups, and SMCs (small mid-cap enterprises) may use a simplified form that the Commission is to establish (Article 11(1)).

### Article 12: record-keeping

High-risk systems "shall technically allow for the automatic recording of events (logs) over the lifetime of the system" (Article 12(1)). The logs must support three things: identifying situations that may present a risk or lead to a substantial modification, post-market monitoring, and the deployer's monitoring of operation (Article 12(2)). The provider keeps the logs, to the extent they are under its control, for a period appropriate to the intended purpose, of at least six months unless Union or national law provides otherwise (Article 19(1)). An [audit trail for agents](/learn/operations/audit-trails-for-agents) is the engineering side of this.

### Article 13: transparency and instructions for use

Operation must be "sufficiently transparent to enable deployers to interpret a system’s output and use it appropriately" (Article 13(1)). The system comes with instructions for use (Article 13(2)) that include, among other things, the provider's identity, the intended purpose, the level of accuracy and its metrics, known risks, the human oversight measures, and how deployers can collect and interpret the logs (Article 13(3)). Informing the people affected is a separate matter, covered by Article 26(11) for deployers and by Article 50.

### Article 14: human oversight

The system must be designed so that it "can be effectively overseen by natural persons during the period in which they are in use" (Article 14(1)). The people assigned to oversight must be able, as appropriate and proportionate, to understand its capacities and limits, stay aware of automation bias, interpret its output, "disregard, override or reverse the output", and "interrupt the system through a ‘stop’ button or a similar procedure" (Article 14(4)). [Human in the loop](/learn/agents/human-in-the-loop) covers approval patterns for agents.

### Article 15: accuracy, robustness and cybersecurity

Systems must achieve "an appropriate level of accuracy, robustness, and cybersecurity, and that they perform consistently in those respects throughout their lifecycle" (Article 15(1)). The accuracy metrics are declared in the instructions for use (Article 15(3)). Cybersecurity measures include, where appropriate, measures against data poisoning, model poisoning, adversarial examples, confidentiality attacks and model flaws (Article 15(5)).

## How the provider shows compliance

Section 3 and Articles 43 to 49 say how the provider proves compliance. The main provider duties in Article 16:

- **Quality management system** (Article 17): written policies, procedures and instructions covering at least the aspects in points (a) to (m), from a regulatory compliance strategy and test procedures to data management, post-market monitoring, incident reporting and an accountability framework. As amended, it is proportionate to the provider's size, "in particular, if the provider is an SME, including a start-up, or an SMC" (Article 17(2)).
- **Documentation and logs**: keep the technical documentation, quality management documentation and declaration for 10 years after launch (Article 18), and the logs under its control (Article 19).
- **Conformity assessment** (Article 43): for most Annex III systems (points 2 to 8), internal control under Annex VI, "which does not provide for the involvement of a notified body" (Article 43(2)). For biometric systems (point 1), the provider may choose internal control only if it applied harmonised standards or common specifications; otherwise a notified body is involved under Annex VII (Article 43(1)). Products under Annex I, Section A follow their own product law's procedure, with the Section 2 requirements part of that assessment (Article 43(3)). A substantial modification triggers a new assessment (Article 43(4)).
- **Declaration and marking**: an EU declaration of conformity (Article 47) and CE marking, which is digital for systems provided digitally, where it can be easily accessed (Article 48).
- **Registration** (Article 49): before launch, the provider registers itself and an Annex III system in the EU database, except critical infrastructure systems (point 2), which are registered at national level (Article 49(1) and (5)).

After launch, the provider runs a post-market monitoring system (Article 72) and reports serious incidents to market surveillance authorities, at the latest 15 days after becoming aware, with shorter limits in some cases (Article 73). Deployers have their own duties under Article 26, such as following the instructions for use and assigning oversight; see [EU AI Act: provider vs deployer](/learn/governance/eu-ai-act-provider-vs-deployer).

## Worked example: a CV-ranking agent

A company builds an agent that reads applications and ranks candidates for its customers' recruiters. Ranking applicants is an Annex III point 4(a) use, systems "to analyse and filter job applications, and to evaluate candidates". Ranking candidates by their CVs is likely to involve profiling as GDPR Article 4(4) defines it (AI Act Article 3(52)); if it does, Article 6(3) cannot take it out. The company is the provider.

The script lists the evidence the team has not yet filed, per article. Each item names the paragraph it comes from; the list is not complete, and the Act does not prescribe this format.

```js
// Which Chapter III, Section 2 requirements still lack evidence?
// A study aid for one high-risk AI system. Each item names the
// paragraph it comes from; read the article before relying on it.

const requirements = [
  { art: "9", title: "Risk management system", items: {
    "risk-register": "known and foreseeable risks identified and analysed (9(2)(a))",
    "test-thresholds": "tests against prior defined metrics and probabilistic thresholds (9(8))" } },
  { art: "10", title: "Data and data governance", items: {
    "data-practices": "governance of training, validation and testing data (10(2))",
    "bias-exam": "examination for possible biases (10(2)(f))" } },
  { art: "11", title: "Technical documentation", items: {
    "tech-doc": "documentation with the Annex IV elements, before launch (11(1))" } },
  { art: "12", title: "Record-keeping", items: {
    "event-logs": "automatic recording of events over the system's lifetime (12(1))" } },
  { art: "13", title: "Transparency to deployers", items: {
    "instructions": "instructions for use (13(2), 13(3))" } },
  { art: "14", title: "Human oversight", items: {
    "override": "a person can disregard, override or reverse an output (14(4)(d))",
    "stop": "a 'stop' button or similar procedure (14(4)(e))" } },
  { art: "15", title: "Accuracy, robustness and cybersecurity", items: {
    "accuracy-declared": "accuracy metrics declared in the instructions (15(3))",
    "attack-measures": "measures against attacks such as data poisoning (15(5))" } },
];

function gaps(evidence) {
  return requirements.map(({ art, title, items }) => {
    const missing = Object.entries(items)
      .filter(([id]) => !evidence.has(id))
      .map(([, text]) => text);
    return { art, title, missing };
  });
}

// A CV-ranking agent part-way through its compliance work.
const evidence = new Set([
  "risk-register", "data-practices", "tech-doc", "event-logs",
  "instructions", "override", "accuracy-declared",
]);

for (const { art, title, missing } of gaps(evidence)) {
  const status = missing.length ? `missing: ${missing.join("; ")}` : "evidence on file";
  console.log(`Art. ${art} ${title}: ${status}`);
}
```

Save it as `gaps.mjs` and run `node gaps.mjs`:

```text
Art. 9 Risk management system: missing: tests against prior defined metrics and probabilistic thresholds (9(8))
Art. 10 Data and data governance: missing: examination for possible biases (10(2)(f))
Art. 11 Technical documentation: evidence on file
Art. 12 Record-keeping: evidence on file
Art. 13 Transparency to deployers: evidence on file
Art. 14 Human oversight: missing: a 'stop' button or similar procedure (14(4)(e))
Art. 15 Accuracy, robustness and cybersecurity: missing: measures against attacks such as data poisoning (15(5))
```

Each gap is engineering work: a test set with pass thresholds fixed before release (see [Agent evals](/learn/testing/agent-evals)), a bias check on the ranking, a way for a recruiter to halt a run, and security testing.

## When the requirements apply

Regulation (EU) 2026/1744, the Digital Omnibus on AI, replaced Article 113(c). Chapter III, Sections 1, 2 and 3, except Article 6(5), apply from:

- **2 December 2027** for systems that are high-risk under Article 6(2) and Annex III;
- **2 August 2028** for systems that are high-risk under Article 6(1) and Annex I.

For high-risk systems placed on the market or put into service before the relevant date, other than the large-scale IT systems covered by Article 111(1), the amended Article 111(2) applies the Regulation "only if, as from that date, those systems are subject to significant changes in their designs"; providers and deployers of high-risk systems intended for use by public authorities must comply by 2 August 2030 in any case.

## Further reading

- [Regulation (EU) 2024/1689, the Artificial Intelligence Act](https://eur-lex.europa.eu/eli/reg/2024/1689/oj) (EUR-Lex): Articles 6, 8 to 19, 43, 47 to 49, 72 and 73, Annexes III, IV, VI and VII
- [Regulation (EU) 2026/1744, the Digital Omnibus on AI](https://eur-lex.europa.eu/eli/reg/2026/1744/oj) (EUR-Lex): the amended Articles 6, 10, 11, 17, 43, 111 and 113 and the new Article 4a
- [AI Act: regulatory framework for AI](https://digital-strategy.ec.europa.eu/en/policies/regulatory-framework-ai) (European Commission)
- Related guides: [EU AI Act risk categories](/learn/governance/eu-ai-act-risk-levels), [EU AI Act: provider vs deployer](/learn/governance/eu-ai-act-provider-vs-deployer), [NIST AI RMF: Govern, Map, Measure, Manage](/learn/governance/nist-ai-rmf-explained), [Audit trails for AI agents](/learn/operations/audit-trails-for-agents), [Human in the loop](/learn/agents/human-in-the-loop), [Agent evals](/learn/testing/agent-evals)
