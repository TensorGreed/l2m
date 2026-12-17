---
title: "Data minimization for LLM apps: what to send a model"
sidebarTitle: "Data minimisation for LLM apps"
description: "GDPR data minimisation applied to LLM apps: send only the fields a task needs, retrieve less, keep logs short, and limit who can see them. With code."
level: intermediate
about: data-minimisation
related: [data-minimisation, gdpr, personal-data, pseudonymisation, anonymisation, data-controller]
---

# Data minimisation for LLM apps

<Term id="data-minimisation">Data minimisation</Term> (US spelling: "minimization") is the GDPR principle that <Term id="personal-data">personal data</Term> must be "adequate, relevant and limited to what is necessary in relation to the purposes for which they are processed" (Article 5(1)(c)). For an LLM application, it means deciding per task which personal data the model, the retrieval step, the tools and the logs actually need, and leaving the rest out. Article 25 makes this a design duty: by default, only the personal data necessary for each purpose is processed, which covers how much is collected, how far it is processed, how long it is stored and who can access it.

This page explains general concepts. It is not legal advice.

## What the law says

Three provisions of the <Term id="gdpr">GDPR</Term> work together.

- **Article 5(1)(c)**, the principle itself, quoted above. Under Article 5(2), the controller must be able to demonstrate compliance with it.
- **Recital 39** explains it: "Personal data should be processed only if the purpose of the processing could not reasonably be fulfilled by other means." It also says the storage period should be "limited to a strict minimum".
- **Article 25**, data protection by design and by default. Article 25(1) asks for "appropriate technical and organisational measures, such as pseudonymisation, which are designed to implement data-protection principles, such as data minimisation, in an effective manner", both when the processing is designed and while it runs. Article 25(2) says that by default only personal data "necessary for each specific purpose of the processing" is processed, and that this "applies to the amount of personal data collected, the extent of their processing, the period of their storage and their accessibility".

The duty sits with the <Term id="data-controller">controller</Term>, the organisation that decides why and how the data is processed; see [Data controller vs processor](/learn/data-protection/data-controller-vs-processor).

The European Data Protection Board's Guidelines 4/2019 on Article 25 (version 2.0, adopted 20 October 2020) add that controllers "should first of all determine whether they even need to process personal data for their relevant purposes", and whether the purposes can be met "by processing less personal data, or having less detailed or aggregated personal data or without having to process personal data at all" (paragraph 74). Its list of key design and default elements for data minimisation includes data avoidance, limitation, access limitation, relevance, necessity, aggregation, pseudonymisation, anonymisation and deletion, efficient data flows that do not create "more copies than necessary", and applying the state of the art (paragraph 76).

Minimisation does not mean using no data. The UK Information Commissioner's Office (ICO), in its guidance on AI and data protection, puts it this way: the principle "does not mean either ‘process no personal data’ or ‘if we process more, we’re going to break the law’. The key is that you only process the personal data you need for your purpose."

## Where personal data enters an LLM app

An LLM application can copy personal data into several places. Each is a place to minimise:

- **The prompt**: user messages, and records the application adds to give the model context.
- **Retrieved context**: documents and chunks pulled from a search index or a <Term id="vector-store">vector store</Term>.
- **Tool calls**: arguments the model sends to tools and the results that come back.
- **Memory**: conversation history and long-term notes kept between sessions.
- **Logs and traces**: stored prompts, responses and tool payloads.
- **Evaluation and training sets**: real conversations reused to test or tune a model.

[GDPR for AI systems](/learn/data-protection/gdpr-for-ai-systems) covers the other principles for each of these.

## Applying the four dimensions

Article 25(2) names four dimensions. Each maps to a design choice in an LLM app.

| Dimension (Art. 25(2)) | Question for an LLM app | Example choice |
|---|---|---|
| Amount collected | Which fields does this task need? | A per-purpose list of fields; an age band instead of a date of birth |
| Extent of processing | Does the model need the data at all? | Work out eligibility in code and send only the result |
| Period of storage | How long are prompts, outputs and memory kept? | Short retention for logs; expiry for memory |
| Accessibility | Who and what can see the data? | Retrieval limited to documents the user may read; few people with log access |

**Amount.** Decide the fields per purpose, not per record. A ticket summary needs the ticket text, not the customer's phone number. Coarsen where the task needs only a category: an age band, a city instead of an address, a count instead of a list.

**Extent.** Not every step needs a model. If a rule can decide something in code, the model can receive the decision rather than the data behind it. The EDPB's question, whether the purpose can be met "without having to process personal data at all", applies to each step.

**Storage.** Logs, traces and memory can keep copies of everything the model saw. Recital 39 asks for storage "limited to a strict minimum". See [AI data retention and erasure](/learn/operations/ai-data-retention-and-erasure) for retention periods and deletion.

**Accessibility.** Article 25(2) also covers who can reach the data. In retrieval, filter by the user's permissions before ranking, so the model never sees documents the user could not open. Limit who can read stored conversations.

The ICO lists techniques for the inference stage of machine learning models: converting personal data into less human-readable formats, "making inferences locally", and "privacy-preserving query approaches". It adds that converted data can still be personal data. For the training stage, it says: "You must not collect personal data on the off-chance that it might be useful in the future", although information may be held "for a foreseeable event that may not occur, but only if you are able to justify it". It also notes that some techniques need minimisation to be balanced with other aims, such as more statistically accurate and non-discriminatory models.

## Example: one record, three purposes

A support application holds a full customer record. Three features call a model: one summarises the latest ticket, one suggests a priority, and one tailors an offer by age group. The function below builds the model input for one purpose from a list of allowed fields, coarsens the date of birth to an age band, and refuses any purpose that has no list.

```js
// Build the model input for one purpose from a full customer record.
// Each purpose lists the fields it needs; everything else stays behind.
// Some fields are coarsened: the task needs the band, not the value.

const record = {
  customerId: "C-1042",
  name: "Dana Novak",
  email: "dana.novak@example.com",
  phone: "+44 20 7946 0000",
  dateOfBirth: "1987-03-14",
  address: "12 Elm Road, Leeds",
  plan: "Business",
  openTickets: 3,
  lastTicketText: "The export to CSV fails since Tuesday's update.",
};

const coarsen = {
  dateOfBirth: (v, today) => {
    const age = Math.floor((today - new Date(v)) / (365.25 * 24 * 3600 * 1000));
    return { ageBand: `${Math.floor(age / 10) * 10}s` };
  },
};

const purposes = {
  "summarise-ticket": ["plan", "lastTicketText"],
  "suggest-priority": ["plan", "openTickets", "lastTicketText"],
  "age-appropriate-offer": ["plan", "dateOfBirth"],
};

function buildInput(purpose, rec, today) {
  const allowed = purposes[purpose];
  if (!allowed) throw new Error(`no field list for purpose "${purpose}"`);
  const input = {};
  for (const field of allowed) {
    Object.assign(input, coarsen[field] ? coarsen[field](rec[field], today) : { [field]: rec[field] });
  }
  const dropped = Object.keys(rec).filter((f) => !allowed.includes(f));
  return { input, dropped };
}

const today = new Date("2026-12-17");
for (const purpose of Object.keys(purposes)) {
  const { input, dropped } = buildInput(purpose, record, today);
  console.log(`${purpose}: ${JSON.stringify(input)}`);
  console.log(`  not sent: ${dropped.join(", ")}`);
}
```

Save it as `minimise.mjs` and run `node minimise.mjs`:

```text
summarise-ticket: {"plan":"Business","lastTicketText":"The export to CSV fails since Tuesday's update."}
  not sent: customerId, name, email, phone, dateOfBirth, address, openTickets
suggest-priority: {"plan":"Business","openTickets":3,"lastTicketText":"The export to CSV fails since Tuesday's update."}
  not sent: customerId, name, email, phone, dateOfBirth, address
age-appropriate-offer: {"plan":"Business","ageBand":"30s"}
  not sent: customerId, name, email, phone, address, openTickets, lastTicketText
```

Three things make this a design measure rather than a one-off filter. The field lists are written down per purpose, so they can be reviewed and shown to an auditor. A new feature cannot send anything until someone writes its list. And the same lists can decide what the application logs.

Two limits remain. Free text, such as a ticket, can itself contain names, numbers or health details that a field list does not see; [Keeping personal data and secrets out of AI prompts](/learn/security/sensitive-data-in-prompts) covers detecting and replacing values inside text. And pseudonymised data is still personal data: the ICO notes that "data protection law still applies to personal data that has undergone pseudonymisation". Coarsened data can be too, if a person can still be identified from it. See [Anonymization vs pseudonymization](/learn/data-protection/anonymization-vs-pseudonymization).

## A checklist

For each feature that calls a model:

1. Name the purpose, and check whether it needs personal data at all.
2. Write the list of fields it needs; coarsen what can be coarsened.
3. Move decisions that rules can make into code, and send the result.
4. Filter retrieval by the user's permissions before the model sees anything.
5. Keep tool arguments and results to the fields the tool needs.
6. Set retention for logs, traces and memory, and decide who can read them.
7. Do not reuse real conversations for evaluation or training without checking the purpose and minimising them first.
8. Review the lists when the feature changes; the EDPB says controllers "should periodically consider whether processed personal data is still adequate, relevant and necessary" (paragraph 73).

## Further reading

- [Regulation (EU) 2016/679, the General Data Protection Regulation](https://eur-lex.europa.eu/eli/reg/2016/679/oj) (EUR-Lex): Article 5(1)(c), Article 25 and Recital 39
- [Guidelines 4/2019 on Article 25 Data Protection by Design and by Default](https://www.edpb.europa.eu/documents/guidelines/guidelines-42019-on-article-25-data-protection-by-design-and-by-default_en) (EDPB): section 3.5, data minimisation
- [Guidance on AI and data protection: security and data minimisation](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/artificial-intelligence/guidance-on-ai-and-data-protection/how-should-we-assess-security-and-data-minimisation-in-ai/) (ICO)
- Related guides: [GDPR for AI systems](/learn/data-protection/gdpr-for-ai-systems), [Data controller vs processor](/learn/data-protection/data-controller-vs-processor), [Keeping personal data and secrets out of AI prompts](/learn/security/sensitive-data-in-prompts), [AI data retention and erasure](/learn/operations/ai-data-retention-and-erasure), [Anonymization vs pseudonymization](/learn/data-protection/anonymization-vs-pseudonymization)
