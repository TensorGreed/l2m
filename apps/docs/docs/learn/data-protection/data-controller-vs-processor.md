---
title: "Data controller vs processor: what is the difference?"
sidebarTitle: "Controller vs processor"
description: "Under the GDPR the controller decides why and how personal data is processed; the processor acts on its behalf. Duties side by side, with AI examples."
level: intermediate
about: data-controller
related: [data-controller, data-processor, gdpr, personal-data, dpia, lawful-basis]
---

# Data controller vs processor

Under the <Term id="gdpr">GDPR</Term>, the <Term id="data-controller">controller</Term> is whoever "determines the purposes and means of the processing of personal data" (Article 4(7)): it decides why the data is processed and the essential parts of how. The <Term id="data-processor">processor</Term> processes <Term id="personal-data">personal data</Term> "on behalf of the controller" (Article 4(8)), under a binding contract and on documented instructions (Article 28). The controller carries the main responsibility; the processor has its own, narrower duties. The role follows what an organisation actually does with a given set of data, not what a contract calls it.

This page explains general concepts. It is not legal advice.

## The definitions

- **Controller**, Article 4(7): "the natural or legal person, public authority, agency or other body which, alone or jointly with others, determines the purposes and means of the processing of personal data".
- **Processor**, Article 4(8): "a natural or legal person, public authority, agency or other body which processes personal data on behalf of the controller".

The European Data Protection Board (EDPB) explains both in Guidelines 07/2020 on the concepts of controller and processor (version 2.1). It calls them "functional concepts in that they aim to allocate responsibilities according to the actual roles of the parties". A controller decides "the why and how of the processing", and a processor needs two things: "that it is a separate entity in relation to the controller and that it processes personal data on the controller’s behalf" (executive summary). Employees are not processors: they act under the controller's direct authority (paragraph 78; Article 29).

### Purposes, essential means, non-essential means

Decisions on the purpose "are clearly always for the controller to make" (paragraph 39). For the means, the EDPB separates two kinds (paragraph 40):

- **Essential means** are reserved to the controller. They include "the type of personal data which are processed", "the duration of the processing", "the categories of recipients" and "the categories of data subjects".
- **Non-essential means** "concern more practical aspects of implementation, such as the choice for a particular type of hard- or software or the detailed security measures which may be left to the processor to decide on."

So a processor can choose its servers and software and still be a processor. Once it decides which data to use, about whom, for how long or for what purpose of its own, it is acting as a controller.

### Contracts do not decide the role

"If one party in fact decides why and how personal data are processed that party will be a controller even if a contract says that it is a processor" (paragraph 29). A contract still helps: where it names the controller and "there is no reason to doubt that this accurately reflects the reality", it can be followed (paragraph 28).

### Joint controllers

When two or more controllers "jointly determine the purposes and means of processing, they shall be joint controllers" (Article 26(1)). They must agree, in a transparent way, who does what, in particular for data subjects' rights and the information notices, and make the essence of that arrangement available to the people concerned (Article 26(2)). Whatever the arrangement says, a person can exercise their rights "in respect of and against each of the controllers" (Article 26(3)).

## Duties side by side

| Topic | Controller | Processor |
|---|---|---|
| Overall responsibility | Implements measures "to ensure and to be able to demonstrate" compliance (Art. 24(1)); accountable for the principles (Art. 5(2)) | Processes only on the controller's documented instructions, unless EU or Member State law requires otherwise (Art. 28(3)(a), Art. 29) |
| Legal basis and notices | Needs a <Term id="lawful-basis">lawful basis</Term> (Art. 6) and informs people (Arts 13, 14) | Relies on the controller's basis; the EDPB says lawfulness "will be derived from the controller’s activity" (para. 80) |
| Choosing the other party | Uses only processors "providing sufficient guarantees" (Art. 28(1)) | Engages another processor only with the controller's prior written authorisation (Art. 28(2)) |
| Contract | Must be in place, in writing, with the Art. 28(3) content | Same contract; it binds the processor |
| Security | Appropriate technical and organisational measures (Art. 32) | The same duty applies directly to the processor (Art. 32) |
| Records | Record of processing activities (Art. 30(1)), with the Art. 30(5) exemption for some organisations under 250 staff | Its own record of processing carried out for each controller (Art. 30(2)) |
| Breaches | Notifies the supervisory authority "without undue delay and, where feasible, not later than 72 hours" unless the breach is unlikely to result in a risk (Art. 33(1)) | Notifies the controller "without undue delay" (Art. 33(2)) |
| Rights requests and <Term id="dpia">DPIAs</Term> | Answers requests; carries out DPIAs (Art. 35) | Assists with both (Art. 28(3)(e), (f)) |
| End of the service | Chooses deletion or return | Deletes or returns the data, as the controller chooses, unless EU or Member State law requires storage (Art. 28(3)(g)) |
| Liability for damage | Liable for damage caused by processing that infringes the GDPR (Art. 82(2)) | Liable only where it breached processor-specific duties or acted "outside or contrary to lawful instructions" (Art. 82(2)) |

## What the contract must say (Article 28(3))

The contract or other legal act sets out the subject-matter and duration of the processing, its nature and purpose, the type of personal data, the categories of data subjects, and the controller's obligations and rights. It must stipulate that the processor:

- (a) processes the data only on documented instructions, including for transfers to a third country or an international organisation, unless EU or Member State law requires otherwise;
- (b) ensures that the people authorised to process the data are bound to confidentiality;
- (c) takes the security measures required by Article 32;
- (d) respects the conditions for engaging another processor;
- (e) helps the controller respond to data subjects' requests;
- (f) helps the controller with Articles 32 to 36: security, breach notification and communication, DPIAs and prior consultation;
- (g) deletes or returns all personal data at the end of the service, at the controller's choice, unless EU or Member State law requires storage;
- (h) makes available the information needed to demonstrate compliance and allows audits.

The processor must also immediately tell the controller if, in its opinion, an instruction infringes data protection law. The EDPB adds that the agreement "should not, however, merely restate the provisions of the GDPR" but say concretely how the requirements will be met (executive summary).

## When a processor becomes a controller

Article 28(10): "if a processor infringes this Regulation by determining the purposes and means of processing, the processor shall be considered to be a controller in respect of that processing." The EDPB's example (paragraph 81) is a marketing provider, named a processor in its contract, that reuses its client's customer database to develop its own business: that added purpose makes it a controller for that processing, and an infringer.

The same organisation can hold both roles for different processing. The EDPB says "the same entity may act at the same time as a controller for certain processing operations and as a processor for others" (paragraph 82).

## In AI systems

The questions are the same; the pieces are new: a model provider, a vector store host, a tracing service, a fine-tuning vendor.

The UK Information Commissioner's Office (ICO), in its guidance on AI and data protection (written for the UK GDPR, and marked as under review after the Data (Use and Access) Act), gives an example of a provider that develops its own AI models and lets clients send queries via an API. The provider "is likely to be a controller" for creating and training its models. For processing data to answer each client's queries, the ICO says: "The client is more likely to be the controller for this element of the processing, and the provider is likely to be a processor." The ICO also lists decisions that may make an organisation a controller in an AI setting, such as "the source and nature of the data used to train an AI model", "feature selection" and "key evaluation metrics and loss functions".

Applied to an LLM application:

- A company that builds a support chatbot on its customers' messages decides why the messages are processed, which data the chatbot sees and how long the logs are kept. It is the controller.
- A hosted model provider that processes those messages only to answer the company's requests, under an Article 28 contract, is likely to be a processor for that processing, as in the ICO's example.
- If that provider also uses the messages for a purpose of its own, such as training its own models, it determines that purpose and is likely to be a controller for that processing.
- Two organisations that together decide why and how a shared model is trained can be joint controllers, and need an Article 26 arrangement.

The script below runs those cases through the tests above.

```python
# Controller, processor or neither, for one processing activity?
# Encodes GDPR Articles 4(7), 4(8), 26 and 29 and the EDPB's essential-means
# test (Guidelines 07/2020, paragraph 40). Each input is a judgement you make first.

def role(a):
    if not a["processes_personal_data"]:
        return "neither: no personal data processed in this activity"
    # decides_purpose and decides_essential_means: for the service as a whole;
    # uses_data_for_own_purposes: a further purpose the party adds for itself.
    if a["decides_purpose"] and a["decides_essential_means"]:
        if a.get("jointly_with"):
            return f"joint controller with {a['jointly_with']} (Art. 26)"
        return "controller: decides the purposes and essential means (Art. 4(7))"
    if not a["separate_entity"]:
        return "part of the controller: staff under its authority (Art. 29)"
    if a["uses_data_for_own_purposes"]:
        return "controller for its own purpose; processor only for the instructed work"
    return "processor: processes the data on the controller's behalf (Art. 4(8))"

activities = {
    "Retailer runs a support chatbot on its customers' messages": dict(
        processes_personal_data=True, decides_purpose=True, decides_essential_means=True,
        separate_entity=True, uses_data_for_own_purposes=False),
    "Model API answers the retailer's requests, no other use": dict(
        processes_personal_data=True, decides_purpose=False, decides_essential_means=False,
        separate_entity=True, uses_data_for_own_purposes=False),
    "Model API also trains its own models on the retailer's chats": dict(
        processes_personal_data=True, decides_purpose=False, decides_essential_means=False,
        separate_entity=True, uses_data_for_own_purposes=True),
    "Two hospitals jointly decide why and how a shared model is trained": dict(
        processes_personal_data=True, decides_purpose=True, decides_essential_means=True,
        jointly_with="the other hospital", separate_entity=True,
        uses_data_for_own_purposes=False),
}

for name, a in activities.items():
    print(name)
    print("  ->", role(a))
```

Save it as `roles.py` and run `python3 roles.py`:

```text
Retailer runs a support chatbot on its customers' messages
  -> controller: decides the purposes and essential means (Art. 4(7))
Model API answers the retailer's requests, no other use
  -> processor: processes the data on the controller's behalf (Art. 4(8))
Model API also trains its own models on the retailer's chats
  -> controller for its own purpose; processor only for the instructed work
Two hospitals jointly decide why and how a shared model is trained
  -> joint controller with the other hospital (Art. 26)
```

The script only asks the questions in order. Whether a decision is "essential" or a use is "its own purpose" is the judgement that matters, and the EDPB notes: "A case-by-case analysis remains necessary" (paragraph 82).

## Which role are you in?

For each processing activity, not for the organisation as a whole, ask:

1. Do you decide why the personal data is processed? If yes, you are a controller.
2. Do you decide which data, about whom, for how long or who receives it? Those are essential means; deciding them points to controller.
3. Do you decide them together with another organisation? Then you may be joint controllers and need an Article 26 arrangement.
4. Do you only act on another organisation's documented instructions, choosing at most the technical set-up? Then you are a processor and need an Article 28 contract.
5. Do you use the data for anything of your own? For that processing you are a controller.

Getting the answer right decides who needs the lawful basis, who answers people's requests, who notifies breaches to the authority and who signs what. For the wider picture of the GDPR and AI, see [GDPR for AI systems](/learn/data-protection/gdpr-for-ai-systems).

## Further reading

- [Regulation (EU) 2016/679, the General Data Protection Regulation](https://eur-lex.europa.eu/eli/reg/2016/679/oj) (EUR-Lex): Articles 4, 24, 26, 28, 29, 30, 32, 33 and 82
- [Guidelines 07/2020 on the concepts of controller and processor in the GDPR](https://www.edpb.europa.eu/documents/guideline/guidelines-072020-on-the-concepts-of-controller-and-processor-in-the-gdpr_en) (EDPB)
- [Guidance on AI and data protection: accountability and governance](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/artificial-intelligence/guidance-on-ai-and-data-protection/what-are-the-accountability-and-governance-implications-of-ai/) (ICO)
- Related guides: [GDPR for AI systems](/learn/data-protection/gdpr-for-ai-systems), [Data minimisation for LLM apps](/learn/data-protection/data-minimisation-for-llm-apps), [PII vs personal data](/learn/data-protection/pii-vs-personal-data), [AI data retention and erasure](/learn/operations/ai-data-retention-and-erasure), [EU AI Act: provider vs deployer](/learn/governance/eu-ai-act-provider-vs-deployer)
