---
title: "EU AI Act rules for general-purpose AI models"
sidebarTitle: "General-purpose AI models"
description: "What the EU AI Act asks of general-purpose AI model providers: documentation, copyright, training summaries, systemic risk duties, the 10^25 FLOP line."
level: intermediate
about: gpai-model
related: [gpai-model, eu-ai-act, provider-ai-act, high-risk-ai-system, ai-governance]
---

# EU AI Act rules for general-purpose AI models

Chapter V of the <Term id="eu-ai-act">EU AI Act</Term> regulates <Term id="gpai-model">general-purpose AI models</Term>, the large models that other AI systems are built on. Their providers must keep technical documentation, give information to the companies that build on the model, have a copyright policy and publish a summary of its training content (Article 53), with a partial exception for some open-source models. Models with systemic risk, presumed when training used more than 10^25 floating point operations (FLOP), carry four more duties: evaluations with adversarial testing, systemic risk assessment and mitigation, serious incident reporting and cybersecurity (Article 55). These duties have applied since 2 August 2025, and the Commission can enforce them, with fines, from 2 August 2026.

This page explains what the articles say. It is not legal advice.

## What counts as a general-purpose AI model

Article 3(63) defines a general-purpose AI model as one that "displays significant generality and is capable of competently performing a wide range of distinct tasks regardless of the way the model is placed on the market and that can be integrated into a variety of downstream systems or applications". Models used for "research, development or prototyping activities before they are placed on the market" are excluded.

The rules apply to the **model**, not to the products built from it. Recital 97 says models "do not constitute AI systems on their own" and need further components, "such as for example a user interface, to become AI systems". An AI system built on a general-purpose model is a general-purpose AI system if it can serve a variety of purposes (Article 3(66)). It is classified by its own use; see [EU AI Act risk categories](/learn/governance/eu-ai-act-risk-levels).

The articles give no numeric test for "significant generality"; Recital 98 points to models "with at least a billion of parameters and trained with a large amount of data using self-supervision at scale". The Commission's guidelines on the scope of these obligations (C(2025) 7719) turn that into an indicative compute criterion: a model is likely general-purpose if "its training compute is greater than 10^23 FLOP and it can generate language (whether in the form of text or audio), text-to-image, or text-to-video" (paragraph 17). It is a pointer, not a rule; exceptions run both ways (paragraph 20). The guidelines are "not legally binding" but "reflect the Commission's interpretation and will guide enforcement", in the words of the Commission's page "Guidelines for providers of general-purpose AI models".

## Two tiers of duties

| | All general-purpose AI models | Models with systemic risk (in addition) |
|---|---|---|
| Documentation for authorities | Technical documentation with at least the Annex XI, Section 1 content, provided to the AI Office and national competent authorities on request (Art. 53(1)(a)) | Annex XI, Section 2 as well: evaluation strategies and results, adversarial testing, system architecture |
| Information for downstream providers | Information with at least the Annex XII content, so integrators understand capabilities and limits (Art. 53(1)(b)) | Same |
| Copyright | A policy to comply with EU copyright law, including text and data mining opt-outs under Directive (EU) 2019/790 (Art. 53(1)(c)) | Same |
| Training content | A public, "sufficiently detailed summary" of training content, on the AI Office template (Art. 53(1)(d)) | Same |
| Non-EU providers | An authorised representative in the EU before market placement (Art. 54) | Same |
| Evaluation | | Model evaluation with standardised protocols, "including conducting and documenting adversarial testing" (Art. 55(1)(a)) |
| Systemic risk | | Assess and mitigate systemic risks at Union level (Art. 55(1)(b)) |
| Incidents | | Track, document and report serious incidents to the AI Office "without undue delay" (Art. 55(1)(c)) |
| Security | | "An adequate level of cybersecurity protection" for the model and its physical infrastructure (Art. 55(1)(d)) |

Annex XI, Section 1 lists, among other things, intended tasks, architecture and number of parameters, the licence, data provenance, training compute and "known or estimated energy consumption". Annex XII adds what an integrator needs, such as the maximum input size, "e.g. context window length".

**Open-source exception.** Article 53(2) lifts the two documentation duties, (a) and (b), for models released under a free and open-source licence that allows access, use, modification and distribution of the model, and whose parameters, including the weights, architecture information and usage information, are public. Article 54(6) lifts the representative duty on the same terms. The copyright policy and training summary still apply, and the exception "shall not apply to general-purpose AI models with systemic risks".

## When a model has systemic risk

Under Article 51(1), a model has systemic risk if it has "high impact capabilities", or if the Commission decides it has equivalent capabilities or impact using the Annex XIII criteria. Article 51(2) presumes high-impact capabilities "when the cumulative amount of computation used for its training measured in floating point operations is greater than 10^25". The Commission may amend these thresholds by delegated act (Article 51(3)).

A provider whose model meets the threshold must notify the Commission "without delay and in any event within two weeks after that requirement is met or it becomes known that it will be met" (Article 52(1)). The guidelines read this as covering planned training: providers "should estimate the cumulative amount of training compute that they will use before starting" the large pre-training run (paragraph 30). A provider may argue that its model, "exceptionally", does not present systemic risks (Article 52(2)); the Commission can reject the arguments (Article 52(3)).

The Commission can also designate a model below the threshold. Annex XIII lists the criteria, including parameters, data set size, training compute, modalities, benchmarks, and reach, which "shall be presumed when it has been made available to at least 10 000 registered business users established in the Union". Article 52(6) requires the Commission to publish, and keep up to date, a list of models with systemic risk.

## The Code of Practice

The General-Purpose AI Code of Practice is a voluntary tool, published on 10 July 2025, in three chapters: Transparency, Copyright, and Safety and Security. The first two cover Article 53; the Safety and Security chapter covers Article 55 and, in the Commission's words, "is only relevant to the small number of providers of the most advanced models". The Commission and the AI Board have confirmed that it is "an adequate voluntary tool" to demonstrate compliance.

Providers that sign it can rely on it to demonstrate compliance (Articles 53(4) and 55(2)), and the Commission "will focus its enforcement activities on monitoring their adherence" (guidelines, paragraph 91). Providers that neither adhere to the Code nor follow a harmonised standard "shall demonstrate alternative adequate means of compliance" (Article 53(4)); the guidelines expect them to report their measures to the AI Office, for example with a gap analysis against the Code (paragraph 92). A code does not give a presumption of conformity. Only harmonised standards do, once published.

Regulation (EU) 2026/1744, the Digital Omnibus on AI, replaced Article 56(6): the Commission, "taking utmost account of the opinion of the Board", assesses whether codes are adequate and publishes its assessment. Its Recital 41 explains that, because codes "do not grant a presumption of conformity", approval by implementing act is "not strictly necessary".

## If you build on someone else's model

Calling a hosted model and building an application on it does not make you the model's provider. When an upstream company first makes a model available to you on the EU market, the guidelines consider the model placed on the market "and the upstream actor to be the provider of the model"; you may be the provider of the system you build (paragraph 55). See [EU AI Act: provider vs deployer](/learn/governance/eu-ai-act-provider-vs-deployer) for your duties as a system provider.

What you are owed is the Annex XII information. Under the Code's Transparency chapter, signatories commit to answer a downstream provider's request "within a reasonable timeframe, and no later than 14 days of receiving the request save for exceptional circumstances" (Measure 1.2). If you build a high-risk system, Article 25(4), as amended in 2026, will require (from 2 December 2027 for Annex III systems) a written agreement on information and assistance with any third party that supplies "an AI system, AI model, tools, services, components, or processes" used in it.

**Fine-tuning and other modifications.** Not every change makes you a model provider. The Commission considers a downstream modifier the provider of the modified model "only if the modification leads to a significant change in the model's generality, capabilities, or systemic risk" (paragraph 59). Its indicative criterion: the modification uses "greater than a third of the training compute of the original model" (paragraph 60). If you cannot know or estimate that value, use a third of 10^23 FLOP, or a third of 10^25 FLOP when the original has systemic risk (paragraph 61). If you cross it, your Article 53 duties cover the modification only, "for example by complementing the already existing technical documentation with information on the modifications" (Recital 109; guidelines paragraph 65), and Article 54 applies (paragraph 66). Modify a model with systemic risk past that line and the result is itself presumed to have systemic risk: you must notify the Commission and meet the Article 55 obligations (paragraphs 67 and 68).

## A rough classification in code

The guidelines approximate the training compute of some dense transformer language models as C ≈ 6 · P · D, with P parameters and D training tokens (Annex, paragraph 129). The models are hypothetical except Model A, which is the guidelines' own example.

```js
// Where does a model sit under the EU AI Act's rules for general-purpose
// AI models? Uses the thresholds of Article 51(2) and the indicative
// criteria in the Commission guidelines C(2025) 7719. A study aid, not a test.

const GPAI_INDICATIVE = 1e23;  // guidelines para 17 (with a language, image or video output)
const SYSTEMIC_PRESUMED = 1e25; // Article 51(2)

// Guidelines Annex A.2.2: C ≈ 6 · P · D for some dense transformer language models.
const trainingCompute = (params, tokens) => 6 * params * tokens;
const fmt = (flop) => flop.toExponential(1).replace("e+", "e");

function classify({ flop, generates }) {
  if (!generates) return "indicative criterion not met: assess Article 3(63) directly";
  if (flop > SYSTEMIC_PRESUMED) return "presumed systemic risk: notify within two weeks (Art. 52(1)); Arts 53 to 55";
  if (flop > GPAI_INDICATIVE) return "indicates a general-purpose AI model: Art. 53 duties (Art. 54 if outside the EU)";
  return "indicates not a general-purpose AI model, unless it is broadly capable anyway";
}

// Guidelines paras 60-61: a downstream modifier becomes the provider of the
// modified model when the modification uses more than a third of the
// original's training compute (or of the threshold, if that is unknown).
function modifierThreshold(original) {
  if (original.flop !== undefined) return original.flop / 3;
  return (original.systemic ? SYSTEMIC_PRESUMED : GPAI_INDICATIVE) / 3;
}

const models = [
  { name: "Model A from the guidelines' Annex A.3", flop: trainingCompute(3.8e9, 3.3e12), generates: true },
  { name: "7B language model, 15T tokens", flop: trainingCompute(7e9, 15e12), generates: true },
  { name: "Frontier model", flop: 3e25, generates: true },
  { name: "Image classifier", flop: 2e23, generates: false },
];

for (const m of models) {
  console.log(`${m.name}: ${fmt(m.flop)} FLOP -> ${classify(m)}`);
}

const base = models[1];
const changes = [
  { name: "Fine-tune on support tickets", flop: 2e21 },
  { name: "Continued pre-training on code", flop: 3e23 },
];
const limit = modifierThreshold(base);
console.log(`\nModifying the 7B model (threshold ${fmt(limit)} FLOP):`);
for (const c of changes) {
  const becomesProvider = c.flop > limit;
  console.log(`${c.name}: ${fmt(c.flop)} FLOP -> ${becomesProvider
    ? "provider of the modified model, duties limited to the modification"
    : "not the model's provider; still the provider of any AI system it builds"}`);
}
```

Save it as `gpai.mjs` and run `node gpai.mjs`:

```text
Model A from the guidelines' Annex A.3: 7.5e22 FLOP -> indicates not a general-purpose AI model, unless it is broadly capable anyway
7B language model, 15T tokens: 6.3e23 FLOP -> indicates a general-purpose AI model: Art. 53 duties (Art. 54 if outside the EU)
Frontier model: 3.0e25 FLOP -> presumed systemic risk: notify within two weeks (Art. 52(1)); Arts 53 to 55
Image classifier: 2.0e23 FLOP -> indicative criterion not met: assess Article 3(63) directly

Modifying the 7B model (threshold 2.1e23 FLOP):
Fine-tune on support tickets: 2.0e21 FLOP -> not the model's provider; still the provider of any AI system it builds
Continued pre-training on code: 3.0e23 FLOP -> provider of the modified model, duties limited to the modification
```

The 7.5e22 for Model A matches the guidelines' own figure (paragraph 134). It falls just under the line, yet it is one of the "widely used models with approximately one billion parameters" the threshold was based on (paragraph 131): the criterion is indicative, and such a model may still be general-purpose (paragraph 20). The Commission expects that "currently few modifications" meet the one-third line (paragraph 64).

## Dates and enforcement

- **2 August 2025**: Chapter V applies (Article 113, point (b)). Regulation (EU) 2026/1744 did not change this date.
- **2 August 2026**: the Commission's enforcement powers apply, including fines on model providers, for intentional or negligent infringements, of up to 3 % of worldwide annual turnover or EUR 15 000 000, whichever is higher (Article 101(1)); Article 101 was excluded from the 2025 date.
- **2 August 2027**: deadline for models placed on the market before 2 August 2025 (Article 111(3)).

The Omnibus also gave the AI Office exclusive competence over AI systems based on general-purpose AI models where model and system come from the same provider "or by providers forming part of the same undertaking", with some exceptions (amended Article 75(1)).

## Further reading

- [Regulation (EU) 2024/1689, the Artificial Intelligence Act](https://eur-lex.europa.eu/eli/reg/2024/1689/oj) (EUR-Lex): Articles 3(63) to (66), 25(4), 51 to 56, 101, 111 and 113, Annexes XI, XII and XIII, Recitals 97, 98 and 109
- [Regulation (EU) 2026/1744, the Digital Omnibus on AI](https://eur-lex.europa.eu/eli/reg/2026/1744/oj) (EUR-Lex): the amended Articles 25(4), 56(6) and 75(1)
- [Guidelines on the scope of obligations for providers of general-purpose AI models](https://digital-strategy.ec.europa.eu/en/library/guidelines-scope-obligations-providers-general-purpose-ai-models-under-ai-act) (European Commission): C(2025) 7719 and its Annex on estimating training compute
- [Guidelines for providers of general-purpose AI models](https://digital-strategy.ec.europa.eu/en/policies/guidelines-gpai-providers) (European Commission): timeline and document submission
- [The General-Purpose AI Code of Practice](https://digital-strategy.ec.europa.eu/en/policies/contents-code-gpai) (European Commission): the three chapters and the Model Documentation Form
- Related guides: [EU AI Act risk categories](/learn/governance/eu-ai-act-risk-levels), [EU AI Act: provider vs deployer](/learn/governance/eu-ai-act-provider-vs-deployer), [EU AI Act high-risk requirements](/learn/governance/eu-ai-act-high-risk-requirements), [What is AI governance?](/learn/governance/what-is-ai-governance)
