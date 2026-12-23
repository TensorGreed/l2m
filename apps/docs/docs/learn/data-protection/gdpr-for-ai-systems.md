---
title: "GDPR and AI: what applies to AI systems?"
sidebarTitle: "GDPR for AI systems"
description: "How the GDPR applies to AI systems: principles, lawful bases, notices, automated decisions, DPIAs, and the EDPB's 2024 opinion on AI models."
level: intermediate
about: gdpr
related: [gdpr, lawful-basis, dpia, personal-data, pseudonymisation, anonymisation]
---

# GDPR and AI systems

The <Term id="gdpr">GDPR</Term> applies to an AI system whenever the system processes <Term id="personal-data">personal data</Term>: in training data, in prompts and retrieved documents, in outputs and in logs. The controller must follow the principles in Article 5, rely on a <Term id="lawful-basis">lawful basis</Term> (Article 6), inform people (Articles 13 and 14), respect limits on solely automated decisions (Article 22), build data protection in (Article 25) and, where the risk is high, carry out a <Term id="dpia">DPIA</Term> first (Article 35). The European Data Protection Board (EDPB) added in December 2024 that a model trained on personal data is not automatically anonymous.

This page explains general concepts. It is not legal advice.

## When the GDPR applies to an AI system

The GDPR (Regulation (EU) 2016/679) has applied since 25 May 2018 (Article 99(2)). For an AI system, personal data can sit in several places:

- **Training data**: scraped web pages, customer records, support tickets.
- **Inputs**: user messages, retrieved documents, tool results.
- **Outputs**: an answer or score about a person.
- **Logs**: stored prompts and responses.
- **The model itself**: in the EDPB's view, below, personal data can remain in its parameters.

The **controller** is the body that "determines the purposes and means of the processing of personal data" (Article 4(7)). A **processor** processes personal data on the controller's behalf (Article 4(8)). A company that builds a hiring assistant on a hosted model decides why and how applicants' data is processed, so it is the controller for that processing; the vendor's role depends on what it does with that data. For what counts as personal data, see [PII vs personal data](/learn/data-protection/pii-vs-personal-data) and [Anonymization vs pseudonymization](/learn/data-protection/anonymization-vs-pseudonymization).

## The principles, applied to AI (Article 5)

Article 5(1) lists six principles, and Article 5(2) adds a seventh: the controller "shall be responsible for, and be able to demonstrate compliance with" them ("accountability").

| Principle | Article | What it means for an AI system |
|---|---|---|
| Lawfulness, fairness and transparency | 5(1)(a) | A lawful basis for each purpose; no hidden uses; people can find out what happens to their data |
| Purpose limitation | 5(1)(b) | Data collected for support is not reused to train an unrelated model without checking compatibility (Article 6(4)) |
| Data minimisation | 5(1)(c) | Send a model only the fields a task needs; strip what it does not |
| Accuracy | 5(1)(d) | Every reasonable step must be taken so that inaccurate data about a person is "erased or rectified without delay" |
| Storage limitation | 5(1)(e) | Logs of prompts and answers are kept no longer than their purpose needs |
| Integrity and confidentiality | 5(1)(f) | Security for training sets, vector stores, logs and model access |
| Accountability | 5(2) | Records that show the above: assessments, decisions, retention rules |

See [AI data retention and erasure](/learn/operations/ai-data-retention-and-erasure) for storage limits and erasure, and [Keeping personal data and secrets out of AI prompts](/learn/security/sensitive-data-in-prompts) for minimisation.

## Lawful bases (Article 6)

Processing is lawful "only if and to the extent that at least one" of six bases applies (Article 6(1)):

- (a) **consent** for one or more specific purposes;
- (b) **contract**: necessary to perform a contract with the person, or to take steps they asked for before one;
- (c) **legal obligation** of the controller;
- (d) **vital interests** of the person or someone else;
- (e) **public task** or official authority;
- (f) **legitimate interests** of the controller or a third party, unless overridden by the person's interests or rights, "in particular where the data subject is a child". Public authorities cannot use (f) for their tasks.

The EDPB's Opinion 28/2024 "recalls that there is no hierarchy between the legal bases provided by the GDPR, and that it is for controllers to identify the appropriate legal basis".

### Legitimate interests: the three-step test

The EDPB opinion examines legitimate interests (Article 6(1)(f)) and recalls the three-step test:

1. **Identify the interest.** It must be lawful, "clearly and precisely articulated" and "real and present (i.e. not speculative)". The opinion's examples include "developing the service of a conversational agent to assist users" and "improving threat detection in an information system".
2. **Necessity.** Will the processing achieve the interest, and is there "no less intrusive way" to do it? The amount of personal data matters here, in light of data minimisation.
3. **Balancing.** Do the person's interests, rights and freedoms override the interest? People's **reasonable expectations** count, which can depend on whether the data was public, the relationship with the controller and the source of the data. Where the person's interests seem to override the controller's, the controller may consider mitigating measures, which the opinion says "should not be confused with the measures that the controller is legally required to adopt anyway".

## Telling people (Articles 13 and 14)

Article 13 covers data collected from the person; Article 14 covers data obtained elsewhere, such as scraped datasets. Both require the purposes, the legal basis, the recipients and the retention period. Where Article 22 decisions are made, both require "meaningful information about the logic involved, as well as the significance and the envisaged consequences" (Articles 13(2)(f) and 14(2)(g)).

Article 14(5)(b) lets a controller skip the notice where providing it "proves impossible or would involve a disproportionate effort". The EDPB opinion says that, for training data collected from public sources such as by web scraping, reliance on that exception "is strictly limited to when the requirements of this provision are fully met".

## Decisions made solely by machine (Article 22)

Article 22(1) gives people "the right not to be subject to a decision based solely on automated processing, including profiling, which produces legal effects concerning him or her or similarly significantly affects him or her". An AI system that rejects loan applications with no person involved in the decision is an example.

Such a decision is allowed only if it is necessary for a contract, authorised by law with safeguards, or based on explicit consent (Article 22(2)). In the contract and consent cases, the controller must offer at least "the right to obtain human intervention on the part of the controller, to express his or her point of view and to contest the decision" (Article 22(3)). Special categories of data, such as health data, are excluded unless Article 22(4)'s conditions are met.

## Data protection by design (Article 25)

Article 25(1) requires the controller to put in place "appropriate technical and organisational measures, such as pseudonymisation" that implement the principles "in an effective manner", both when it designs the processing and while it runs. Article 25(2) adds a default: only the personal data necessary for each purpose is processed, which covers the amount collected, the extent of processing, the storage period and who can access it.

## DPIAs (Article 35)

Article 35(1) requires a data protection impact assessment "where a type of processing in particular using new technologies, and taking into account the nature, scope, context and purposes of the processing, is likely to result in a high risk to the rights and freedoms of natural persons". The controller carries it out "prior to the processing".

Article 35(3) names three cases that always need one:

- (a) a systematic and extensive evaluation of personal aspects, based on automated processing including profiling, on which decisions with legal or similarly significant effects are based;
- (b) large-scale processing of special categories of data or of data on criminal convictions and offences;
- (c) systematic monitoring of a publicly accessible area on a large scale.

National supervisory authorities also publish lists of processing that needs a DPIA (Article 35(4)). Article 35(7) sets the minimum content. [DPIAs for AI systems](/learn/data-protection/dpia-for-ai) walks through one.

Deployers of high-risk systems under the EU AI Act use the provider's information for their DPIA (AI Act Article 26(9)). See [EU AI Act: provider vs deployer](/learn/governance/eu-ai-act-provider-vs-deployer).

## The EDPB opinion on AI models (Opinion 28/2024)

The EDPB adopted Opinion 28/2024 "on certain data protection aspects related to the processing of personal data in the context of AI models" on 17 December 2024, at the request of the Irish supervisory authority. It answers four questions.

**Is a trained model anonymous?** Not automatically. The EDPB "considers that AI models trained on personal data cannot, in all cases, be considered anonymous" (paragraph 34). Some models are designed to output personal data about people in the training set, such as a model fine-tuned on one person's voice recordings to mimic their voice; those "cannot be considered anonymous" (paragraph 29). For other models, personal data "may still remain 'absorbed' in the parameters of the model" (paragraph 31). A model is anonymous only if both the likelihood of extracting personal data about people in the training data and the likelihood of obtaining it from queries are "insignificant", taking into account "all the means reasonably likely to be used". Supervisory authorities assess the claim case by case, from the controller's documentation.

**Legitimate interests.** The opinion applies the three-step test above to both development and deployment.

**What if the model was developed unlawfully?** The opinion describes three scenarios:

1. Personal data stays in the model and the same controller deploys it: whether the unlawful development affects the later processing is decided case by case.
2. Personal data stays in the model and another controller deploys it: the deployer should have assessed, as part of its accountability, that the model was not developed by unlawfully processing personal data, considering for example the source of the data.
3. The model is anonymised before deployment: if its later operation does not process personal data, the GDPR does not apply to that operation, and "the unlawfulness of the initial processing should not impact the subsequent operation of the model". New personal data processed in deployment is covered by the GDPR as usual.

## A proposal to watch: COM(2025) 837

On 19 November 2025 the European Commission proposed a "Digital Omnibus" (COM(2025) 837) that would amend the GDPR and other digital laws. Among other changes, it would add an Article 88c saying that, where processing personal data is necessary for the controller's interests in the development and operation of an AI system or AI model, it "may be pursued for legitimate interests within the meaning of Article 6(1)(f)", subject to safeguards and an unconditional right to object. It is a proposal, not law: the European Parliament's Legislative Observatory lists procedure 2025/0360(COD) as "Awaiting committee decision".

## A first-pass screen in code

The script below records one processing activity and flags which articles need attention. It encodes only Articles 6(1), 22(1) and 35(3), and the three-step test from the EDPB opinion. Each input is a judgement you make first.

```python
# First-pass GDPR screen for one AI processing activity.
# Encodes only Articles 6(1), 22(1) and 35(3) and the EDPB's three-step test.

LAWFUL_BASES = {"consent", "contract", "legal_obligation",
                "vital_interests", "public_task", "legitimate_interests"}

def screen(a):
    notes = []
    if a["lawful_basis"] not in LAWFUL_BASES:
        notes.append("no Article 6(1) basis named: processing is not lawful")
    if a["lawful_basis"] == "legitimate_interests" and not a.get("balancing_test_done"):
        notes.append("legitimate interests: record the three-step test (interest, necessity, balancing)")
    if a["solely_automated"] and a["legal_or_similar_effect"]:
        notes.append("Article 22(1) decision: needs an Article 22(2) exception and safeguards")
    if a["profiling_decisions_with_effects"]:
        notes.append("DPIA required: Article 35(3)(a)")
    if a["large_scale_special_categories"]:
        notes.append("DPIA required: Article 35(3)(b)")
    if a["large_scale_public_monitoring"]:
        notes.append("DPIA required: Article 35(3)(c)")
    return notes or ["no listed trigger; still check Article 35(1) and your authority's DPIA list"]

activities = {
    "Support assistant answering order questions": dict(
        lawful_basis="contract", solely_automated=False, legal_or_similar_effect=False,
        profiling_decisions_with_effects=False, large_scale_special_categories=False,
        large_scale_public_monitoring=False),
    "Model that auto-rejects loan applications": dict(
        lawful_basis="legitimate_interests", balancing_test_done=False,
        solely_automated=True, legal_or_similar_effect=True,
        profiling_decisions_with_effects=True, large_scale_special_categories=False,
        large_scale_public_monitoring=False),
}

for name, a in activities.items():
    print(name)
    for n in screen(a):
        print("  -", n)
```

Save it as `screen.py` and run `python3 screen.py`:

```text
Support assistant answering order questions
  - no listed trigger; still check Article 35(1) and your authority's DPIA list
Model that auto-rejects loan applications
  - legitimate interests: record the three-step test (interest, necessity, balancing)
  - Article 22(1) decision: needs an Article 22(2) exception and safeguards
  - DPIA required: Article 35(3)(a)
```

It cannot tell you whether a basis is right or processing is "large scale"; it only makes sure the questions are asked and the answers recorded.

## Further reading

- [Regulation (EU) 2016/679, the General Data Protection Regulation](https://eur-lex.europa.eu/eli/reg/2016/679/oj) (EUR-Lex): Articles 4, 5, 6, 13, 14, 22, 25, 35 and 99
- [Opinion 28/2024 on certain data protection aspects related to the processing of personal data in the context of AI models](https://www.edpb.europa.eu/system/files/2024-12/edpb_opinion_202428_ai-models_en.pdf) (EDPB)
- [Procedure 2025/0360(COD), Digital Omnibus](https://oeil.europarl.europa.eu/oeil/en/procedure-file?reference=2025/0360(COD)) (European Parliament Legislative Observatory)
- [Regulation (EU) 2024/1689, the Artificial Intelligence Act](https://eur-lex.europa.eu/eli/reg/2024/1689/oj) (EUR-Lex): Article 26(9) on DPIAs, and Article 27(4) as replaced by Regulation (EU) 2026/1744 (a fundamental rights impact assessment may cross-refer to the DPIA)
- Related guides: [PII vs personal data](/learn/data-protection/pii-vs-personal-data), [Anonymization vs pseudonymization](/learn/data-protection/anonymization-vs-pseudonymization), [Keeping personal data and secrets out of AI prompts](/learn/security/sensitive-data-in-prompts), [AI data retention and erasure](/learn/operations/ai-data-retention-and-erasure), [EU AI Act: provider vs deployer](/learn/governance/eu-ai-act-provider-vs-deployer)
