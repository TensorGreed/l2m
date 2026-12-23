---
title: "EU AI Act: provider vs deployer, who does what?"
sidebarTitle: "Provider vs deployer"
description: "Under the EU AI Act the provider develops an AI system and offers it under its own name; the deployer uses it. Duties side by side, and when roles change."
level: intermediate
about: provider-ai-act
related: [provider-ai-act, deployer, eu-ai-act, dpia, human-in-the-loop, audit-log]
---

# EU AI Act: provider vs deployer

Under the <Term id="eu-ai-act">EU AI Act</Term>, the <Term id="provider-ai-act">provider</Term> is whoever develops an AI system, or has it developed, and places it on the market or puts it into service under its own name or trademark. The <Term id="deployer">deployer</Term> is whoever uses an AI system under its authority. For high-risk systems, the provider carries the heavier duties, such as conformity assessment and CE marking; the deployer uses the system as instructed, assigns human oversight and keeps the logs it controls. One organisation can be both, and a deployer becomes a provider if it puts its name on a high-risk system, substantially modifies one, or changes a system's purpose so that it becomes high-risk.

This page explains what the articles say. It is not legal advice.

## The definitions

Article 3 of Regulation (EU) 2024/1689 defines both roles.

- **Provider**, Article 3(3): "a natural or legal person, public authority, agency or other body that develops an AI system or a general-purpose AI model or that has an AI system or a general-purpose AI model developed and places it on the market or puts the AI system into service under its own name or trademark, whether for payment or free of charge".
- **Deployer**, Article 3(4): "a natural or legal person, public authority, agency or other body using an AI system under its authority except where the AI system is used in the course of a personal non-professional activity".

Both are **operators**. Article 3(8) defines an operator as "a provider, product manufacturer, deployer, authorised representative, importer or distributor".

Two other definitions matter here. "Putting into service" includes supplying a system "for own use in the Union for its intended purpose" (Article 3(11)). So a company that builds an AI system for its own use, under its own name, is its provider and its deployer. A "substantial modification" is a change after the system was placed on the market or put into service that the provider's initial conformity assessment did not foresee or plan, and that affects compliance with the high-risk requirements or changes the intended purpose that was assessed (Article 3(23)).

Under Article 2(1), the Act also reaches providers and deployers outside the EU "where the output produced by the AI system is used in the Union".

## Duties side by side

Every row below except the last applies to **high-risk** systems only. Article 50 transparency is the exception: it applies to the listed kinds of system whatever their risk level.

| Topic | Provider | Deployer |
|---|---|---|
| Meeting the requirements | Ensure the system complies with Chapter III, Section 2: risk management, data, documentation, logging, transparency, human oversight, accuracy, robustness and cybersecurity (Art. 16(a)) | Use the system in accordance with its instructions for use (Art. 26(1)) |
| Quality and documentation | Quality management system (Art. 16(c), 17); keep documentation (Art. 16(d)) | None of these |
| Conformity | Conformity assessment before market or service, EU declaration of conformity, CE marking (Art. 16(f)–(h)) | None of these |
| Registration | Register in the EU database (Art. 16(i), 49(1)) | Public authorities and Union bodies register their use; they must not use a system that is not registered (Art. 26(8)) |
| Human oversight | Design the system so people can oversee it (Section 2) | Assign oversight to people with "the necessary competence, training and authority" (Art. 26(2)) |
| Input data | Data governance for training, validation and testing data (Section 2) | Where it controls input data, ensure it is relevant and sufficiently representative (Art. 26(4)) |
| Logs | Keep the automatically generated logs when under its control (Art. 16(e)) | Keep the logs under its control for a period appropriate to the purpose, "of at least six months" unless other law says otherwise (Art. 26(6)) |
| Monitoring and incidents | Corrective action and information duties (Art. 16(j), 20) | Monitor operation; if a risk appears, inform the provider or distributor and the market surveillance authority and suspend use; report serious incidents (Art. 26(5)) |
| Telling people | Name and contact address on the system or its documentation (Art. 16(b)) | Employers inform workers' representatives and affected workers before use at work (Art. 26(7)); for Annex III systems that make or assist decisions about people, inform those people (Art. 26(11)) |
| Impact assessments | None under Art. 27 | Fundamental rights impact assessment for some deployers (Art. 27, below); use the provider's information for a GDPR <Term id="dpia">DPIA</Term> where applicable (Art. 26(9)) |
| Transparency, any risk level | Tell people they are interacting with an AI system unless obvious (Art. 50(1)); mark synthetic audio, image, video or text as AI-generated in a machine-readable format (Art. 50(2)) | Inform people exposed to emotion recognition or biometric categorisation (Art. 50(3)); disclose deep fakes, and AI-generated text published to inform the public on matters of public interest unless a person holds editorial responsibility (Art. 50(4)) |

### Who must do a fundamental rights impact assessment

Article 27 applies only to deployers, and only to some of them. Before deploying a high-risk system listed under Article 6(2), except systems in the critical infrastructure area (Annex III point 2), these deployers must assess the impact on fundamental rights:

- bodies governed by public law;
- private entities providing public services;
- deployers of systems that evaluate creditworthiness or establish a credit score (Annex III point 5(b)), or that do risk assessment and pricing for life and health insurance (point 5(c)).

It covers the processes, period and frequency of use, the people affected, the risks of harm, human oversight, and the response if risks materialise (Article 27(1)(a)–(f)). The deployer does it before first use and notifies the market surveillance authority of the results (Article 27(2) and (3)).

## When a deployer becomes a provider

Article 25(1) turns a distributor, importer, deployer or other third party into the provider of a high-risk system, with the provider's Article 16 duties, in three cases:

1. **Its name on the system.** It puts its name or trademark on a high-risk system already placed on the market or put into service. Contracts may allocate the obligations otherwise (Art. 25(1)(a)).
2. **Substantial modification.** It makes a substantial modification to a high-risk system already on the market or in service, and the system remains high-risk (Art. 25(1)(b)).
3. **New, high-risk purpose.** It changes the intended purpose of a system that was not high-risk, including a general-purpose AI system, so that it becomes high-risk (Art. 25(1)(c)).

When that happens, the original provider is no longer the provider of that specific system, but it must cooperate with the new provider (Art. 25(2)), unless it "has clearly specified that its AI system is not to be changed into a high-risk AI system".

## Worked examples

**A company builds a support chatbot on a hosted model.** It writes the prompts, connects its data and runs the assistant on its own website under its own brand. On a plain reading of Article 3(3), that makes it the chatbot's **provider**, and it is also its **deployer**. The chatbot is not high-risk, so of the duties on this page, Article 50 is what applies: tell users they are talking to an AI system, and mark generated text (Article 50(2)). The company behind the hosted model is a general-purpose AI model provider, with duties under Chapter V; see [EU AI Act risk categories](/learn/governance/eu-ai-act-risk-levels#general-purpose-ai-models-a-separate-track) and [the rules for general-purpose AI models](/learn/governance/eu-ai-act-gpai-obligations).

**A bank uses a vendor's credit-scoring system unchanged.** Credit scoring is high-risk (Annex III point 5(b)). The vendor is the provider and the bank a **deployer**, with the Article 26 duties and, because point 5(b) is named in Article 27, a fundamental rights impact assessment before first use.

**A reseller puts its brand on a high-risk system.** It sells a vendor's CV-ranking system (high-risk under Annex III point 4(a)) under its own name. Under Article 25(1)(a) it becomes the **provider**, unless contracts allocate the obligations otherwise.

**An employer substantially modifies a high-risk system.** It retrains a vendor's CV-ranking system in a way the vendor's conformity assessment did not foresee, affecting compliance; the system stays high-risk. Under Article 25(1)(b) the employer becomes its **provider** as well as its deployer.

**An employer repurposes a general chatbot.** It sets up a general-purpose chat assistant to filter job applications. Filtering applications is an Annex III point 4(a) use, so unless Article 6(3) takes it out the system becomes high-risk, and under Article 25(1)(c) the employer becomes its **provider**.

## Which role are you in?

Ask these questions for each AI system, in this order.

1. Did you develop the system, or have it developed, and do you place it on the market or put it into service (including for your own use) under your own name or trademark? Then you are its provider (Art. 3(3)).
2. Is the system high-risk, and did you put your name or trademark on it after someone else placed it on the market or put it into service? Then you are its provider (Art. 25(1)(a)).
3. Is it high-risk, and did you make a substantial modification after which it stays high-risk? Provider (Art. 25(1)(b)).
4. Did you change the intended purpose of a system that was not high-risk, so that it now is? Provider (Art. 25(1)(c)).
5. Do you use the system under your authority, other than in a personal, non-professional activity? Then you are a deployer (Art. 3(4)), whatever the answers above.

The same questions as a small script. It encodes only Articles 3(3), 3(4) and 25(1), and each input is a judgement you make first:

```js
// Which EU AI Act role does an organisation hold for one AI system?
// Encodes only Article 3(3), 3(4) and Article 25(1). A study aid.

function role(s) {
  const reasons = [];
  if (s.developsOrHasDeveloped && s.underOwnNameOrTrademark && s.placesOnMarketOrPutsIntoService) {
    reasons.push("provider: develops it (or has it developed) and places it on the market or puts it into service under its own name (Art. 3(3))");
  }
  if (s.highRisk && s.putsOwnNameOnIt) {
    reasons.push("provider: puts its name or trademark on a high-risk system already on the market (Art. 25(1)(a))");
  }
  if (s.highRisk && s.substantiallyModifies) {
    reasons.push("provider: substantial modification of a high-risk system that stays high-risk (Art. 25(1)(b))");
  }
  if (!s.wasHighRisk && s.highRisk && s.changesIntendedPurpose) {
    reasons.push("provider: changes the intended purpose so the system becomes high-risk (Art. 25(1)(c))");
  }
  if (s.usesUnderOwnAuthority && !s.personalNonProfessional) {
    reasons.push("deployer: uses the system under its authority (Art. 3(4))");
  }
  return reasons.length ? reasons : ["neither provider nor deployer of this system"];
}

const base = { developsOrHasDeveloped: false, underOwnNameOrTrademark: false,
  placesOnMarketOrPutsIntoService: false, highRisk: false, wasHighRisk: false,
  putsOwnNameOnIt: false, substantiallyModifies: false, changesIntendedPurpose: false,
  usesUnderOwnAuthority: false, personalNonProfessional: false };

const cases = {
  "Shop builds a support chatbot on a hosted model and runs it on its own site": { ...base,
    developsOrHasDeveloped: true, underOwnNameOrTrademark: true,
    placesOnMarketOrPutsIntoService: true, usesUnderOwnAuthority: true },
  "Bank uses a vendor's credit-scoring system unchanged": { ...base,
    highRisk: true, wasHighRisk: true, usesUnderOwnAuthority: true },
  "Reseller sells a vendor's CV-ranking system under its own brand": { ...base,
    highRisk: true, wasHighRisk: true, putsOwnNameOnIt: true },
  "Employer retrains a vendor's CV-ranking system beyond what was assessed": { ...base,
    highRisk: true, wasHighRisk: true, substantiallyModifies: true, usesUnderOwnAuthority: true },
  "Employer turns a general chatbot into a tool that filters job applicants": { ...base,
    highRisk: true, wasHighRisk: false, changesIntendedPurpose: true, usesUnderOwnAuthority: true },
};

for (const [name, s] of Object.entries(cases)) {
  console.log(`${name}:`);
  for (const r of role(s)) console.log(`  - ${r}`);
}
```

Save it as `role.mjs` and run `node role.mjs`:

```text
Shop builds a support chatbot on a hosted model and runs it on its own site:
  - provider: develops it (or has it developed) and places it on the market or puts it into service under its own name (Art. 3(3))
  - deployer: uses the system under its authority (Art. 3(4))
Bank uses a vendor's credit-scoring system unchanged:
  - deployer: uses the system under its authority (Art. 3(4))
Reseller sells a vendor's CV-ranking system under its own brand:
  - provider: puts its name or trademark on a high-risk system already on the market (Art. 25(1)(a))
Employer retrains a vendor's CV-ranking system beyond what was assessed:
  - provider: substantial modification of a high-risk system that stays high-risk (Art. 25(1)(b))
  - deployer: uses the system under its authority (Art. 3(4))
Employer turns a general chatbot into a tool that filters job applicants:
  - provider: changes the intended purpose so the system becomes high-risk (Art. 25(1)(c))
  - deployer: uses the system under its authority (Art. 3(4))
```

The script does not decide whether a system is high-risk or whether a change is substantial. Those are the hard questions, and they need the full text of Articles 3(23) and 6 and Annex III.

## When the duties apply

The definitions in Article 3 apply from 2 February 2025. Article 50 applies from the general date, 2 August 2026; providers of generative systems placed on the market before that date have until 2 December 2026 to meet the marking duty in Article 50(2) (Article 111(4), added by Regulation (EU) 2026/1744).

Articles 16, 25, 26 and 27 sit in Chapter III, Section 3. Regulation (EU) 2026/1744, the Digital Omnibus on AI, moved the dates for Sections 1 to 3: they apply from 2 December 2027 for systems that are high-risk under Article 6(2) and Annex III, and from 2 August 2028 for systems under Article 6(1) and Annex I.

The same regulation replaced Article 25(2), listing what the original provider's cooperation includes, such as informing new providers "about known limitations and failure modes", and Article 27(4), so a deployer may cross-reference its GDPR DPIA in the fundamental rights impact assessment. It did not amend Articles 3(3), 3(4), 3(8), 16 or 26, or Article 50(1) to (4).

## Further reading

- [Regulation (EU) 2024/1689, the Artificial Intelligence Act](https://eur-lex.europa.eu/eli/reg/2024/1689/oj) (EUR-Lex): Articles 2, 3, 16, 25, 26, 27 and 50, Annex III
- [Regulation (EU) 2026/1744, the Digital Omnibus on AI](https://eur-lex.europa.eu/eli/reg/2026/1744/oj) (EUR-Lex): the amended Articles 25, 27, 111 and 113
- [AI Act: regulatory framework for AI](https://digital-strategy.ec.europa.eu/en/policies/regulatory-framework-ai) (European Commission)
- Related guides: [EU AI Act risk categories](/learn/governance/eu-ai-act-risk-levels), [What is AI governance?](/learn/governance/what-is-ai-governance), [GDPR for AI systems](/learn/data-protection/gdpr-for-ai-systems), [Human in the loop](/learn/agents/human-in-the-loop), [Audit trails for AI agents](/learn/operations/audit-trails-for-agents)
