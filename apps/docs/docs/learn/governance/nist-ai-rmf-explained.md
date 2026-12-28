---
title: "NIST AI RMF explained: Govern, Map, Measure, Manage"
sidebarTitle: "NIST AI RMF explained"
description: "The NIST AI RMF core in depth: the four functions, their 19 categories and 72 subcategories, profiles, the Playbook, and the December 2026 draft 2.0."
level: intermediate
about: nist-ai-rmf
related: [nist-ai-rmf, ai-governance, eval, audit-log, human-in-the-loop]
---

# NIST AI RMF explained

The <Term id="nist-ai-rmf">NIST AI Risk Management Framework</Term> (AI RMF 1.0, published as NIST AI 100-1 in January 2023) organises AI risk work into four functions. **Govern** sets up the policies, roles and culture; **Map** establishes the context and risks of one AI system; **Measure** tests and tracks those risks; **Manage** prioritises them and plans the response. The four functions break down into 19 categories and 72 subcategories, each an outcome to reach rather than a step to tick. The framework is voluntary. On 9 December 2026 NIST released a draft version 2.0, retitled the Super Intelligence Risk Management Framework (SI RMF 2.0), for public comment; it keeps the four functions.

## The core at a glance

NIST calls the core "outcomes and actions that enable dialogue, understanding, and activities to manage AI risks and responsibly develop trustworthy AI systems". Each function has categories, and each category has subcategories. The counts below come from Tables 1 to 4 of NIST AI 100-1.

| Function | What it covers | Categories | Subcategories |
|---|---|---|---|
| Govern | Policies, accountability, culture, engagement, third parties | 6 | 19 |
| Map | Context, categorisation, benefits and costs, component risks, impacts | 5 | 18 |
| Measure | Methods and metrics, evaluation, tracking over time, feedback on measurement | 4 | 22 |
| Manage | Prioritised responses, benefit and impact strategies, third-party risks, response and recovery | 4 | 13 |

Subcategories have ids such as GOVERN 1.6 or MEASURE 2.11, which makes them easy to cite in a risk register. The framework says the actions "do not constitute a checklist, nor are they necessarily an ordered set of steps", and organisations may pick the categories and subcategories that fit their resources. [NIST AI RMF vs ISO/IEC 42001](/learn/governance/nist-ai-rmf-vs-iso-42001) covers the framework's two parts and the seven trustworthiness characteristics; this page goes through the core.

## Govern: the cross-cutting function

NIST describes Govern as "a cross-cutting function that is infused throughout AI risk management and enables the other functions of the process". Its six categories cover:

1. Policies, processes, procedures and practices for mapping, measuring and managing AI risk (GOVERN 1), including understanding legal requirements (1.1), an inventory of AI systems (1.6) and decommissioning (1.7).
2. Accountability structures (GOVERN 2): documented roles, training, and executive leadership taking "responsibility for decisions about risks associated with AI system development and deployment" (2.3).
3. Workforce diversity, equity, inclusion and accessibility (GOVERN 3), including roles for human-AI configurations and oversight (3.2).
4. A culture that considers and communicates AI risk (GOVERN 4), including practices that "enable AI testing, identification of incidents, and information sharing" (4.3).
5. Engagement with relevant AI actors (GOVERN 5): collecting and acting on feedback from people outside the team.
6. Risks and benefits from third-party software, data and other supply chain issues (GOVERN 6).

[What is AI governance?](/learn/governance/what-is-ai-governance) shows how these outcomes turn into an inventory, roles and a review checklist.

## Map: context first

"The MAP function establishes the context to frame risks related to an AI system." Its categories cover the context (MAP 1: purposes, users, laws, the organisation's risk tolerance), the categorisation of the system and its knowledge limits (MAP 2), its capabilities, benefits and costs (MAP 3), risks of every component including third-party data and software (MAP 4), and the likelihood and magnitude of each impact (MAP 5).

Map ends with a decision. After it, NIST says, users "should have sufficient contextual knowledge about AI system impacts to inform an initial go/no-go decision about whether to design, develop, or deploy an AI system." Outcomes of Map "are the basis for the MEASURE and MANAGE functions".

## Measure: test, evaluate, track

Measure "employs quantitative, qualitative, or mixed-method tools, techniques, and methodologies to analyze, assess, benchmark, and monitor AI risk and related impacts". NIST adds that "AI systems should be tested before their deployment and regularly while in operation."

It has the most subcategories, mostly in MEASURE 2, which evaluates the system against each trustworthiness characteristic: performance in conditions similar to deployment (2.3), monitoring in production (2.4), validity and reliability (2.5), safety (2.6), security and resilience (2.7), privacy (2.10), fairness and bias (2.11) and others. MEASURE 1 picks the methods and metrics, MEASURE 3 tracks risks over time and collects feedback from users and affected communities, and MEASURE 4 checks whether the measurements themselves work. In engineering terms, MEASURE 2.3 and 2.4 are where [agent evals](/learn/testing/agent-evals) and [regression testing](/learn/testing/regression-testing-agents) fit.

## Manage: decide and respond

Manage "entails allocating risk resources to mapped and measured risks on a regular basis and as defined by the GOVERN function". MANAGE 1 starts with a determination of "whether the AI system achieves its intended purposes and stated objectives and whether its development or deployment should proceed" (1.1), then prioritises treatment. Response options "can include mitigating, transferring, avoiding, or accepting" (1.3). MANAGE 2 includes mechanisms to "supersede, disengage, or deactivate AI systems that demonstrate performance or outcomes inconsistent with intended use" (2.4). MANAGE 3 covers third-party resources and pre-trained models. MANAGE 4 covers post-deployment monitoring plans (4.1), continual improvement (4.2) and communicating incidents and errors (4.3).

## In what order?

The functions are not a pipeline. In NIST's words: "Assuming a governance structure is in place, functions may be performed in any order across the AI lifecycle as deemed to add value by a user of the framework. After instituting the outcomes in GOVERN, most users of the AI RMF would start with the MAP function and continue to MEASURE or MANAGE." The process "should be iterative". Each function section ends with a reminder to keep applying it as contexts, risks and knowledge change.

## Profiles: current and target

A profile applies the functions, categories and subcategories to one setting. Use-case profiles cover one application, such as hiring; cross-sectoral profiles cover risks common across sectors, such as the use of large language models. **Temporal profiles** describe a current state or a target state, and "Comparing Current and Target Profiles likely reveals gaps to be addressed". The framework "does not prescribe profile templates".

## The Playbook

The NIST AI RMF Playbook, on the NIST AI Resource Center, "provides suggested actions for achieving the outcomes laid out in the AI Risk Management Framework", aligned to each subcategory. NIST says it "is neither a checklist nor set of steps to be followed in its entirety" and that "Playbook suggestions are voluntary". It can be downloaded as PDF, CSV, Excel or JSON. The Playbook page notes: "The AI RMF 1.0 is being updated. The Playbook will be updated after the AI RMF is revised."

## Worked example: a complaint-triage agent

A team runs an LLM agent that reads incoming customer complaints and suggests a priority. It picks eight subcategories that matter most for this system, rates where it stands today and sets a target of "done" for each. The script compares the two profiles and lists the gaps, worst first.

```js
// Compare a current and a target profile for one AI system.
// Subcategory ids from NIST AI 100-1, Tables 1 to 4; wording shortened.
// The levels are this team's own scale; NIST prescribes no profile template.

const subcategories = {
  "GOVERN 1.6": "Mechanisms are in place to inventory AI systems",
  "GOVERN 2.1": "Roles, responsibilities and lines of communication are documented",
  "MAP 1.1": "Intended purposes, context and expected users are documented",
  "MAP 1.5": "Organizational risk tolerances are determined and documented",
  "MEASURE 2.3": "Performance is measured for conditions similar to deployment",
  "MEASURE 2.11": "Fairness and bias are evaluated and documented",
  "MANAGE 1.3": "Responses to high-priority risks are planned and documented",
  "MANAGE 4.1": "Post-deployment monitoring plans are implemented",
};

const levels = ["none", "partial", "done"];

const current = {
  "GOVERN 1.6": "done", "GOVERN 2.1": "partial", "MAP 1.1": "done",
  "MAP 1.5": "none", "MEASURE 2.3": "partial", "MEASURE 2.11": "none",
  "MANAGE 1.3": "partial", "MANAGE 4.1": "none",
};

const target = Object.fromEntries(Object.keys(subcategories).map((id) => [id, "done"]));

const gaps = Object.keys(subcategories)
  .map((id) => ({ id, now: current[id], want: target[id] }))
  .filter((g) => levels.indexOf(g.now) < levels.indexOf(g.want))
  .sort((a, b) => levels.indexOf(a.now) - levels.indexOf(b.now));

console.log(`${gaps.length} of ${Object.keys(subcategories).length} subcategories below target`);
for (const g of gaps) {
  console.log(`  ${g.id.padEnd(12)} ${g.now.padEnd(8)} -> ${g.want}  ${subcategories[g.id]}`);
}
```

Save it as `profile.mjs` and run `node profile.mjs`:

```text
6 of 8 subcategories below target
  MAP 1.5      none     -> done  Organizational risk tolerances are determined and documented
  MEASURE 2.11 none     -> done  Fairness and bias are evaluated and documented
  MANAGE 4.1   none     -> done  Post-deployment monitoring plans are implemented
  GOVERN 2.1   partial  -> done  Roles, responsibilities and lines of communication are documented
  MEASURE 2.3  partial  -> done  Performance is measured for conditions similar to deployment
  MANAGE 1.3   partial  -> done  Responses to high-priority risks are planned and documented
```

Each gap becomes an action. For MAP 1.5, the team writes down which wrong priorities it can tolerate: for example, no urgent complaint may be marked low. For MEASURE 2.11, it checks whether suggested priorities differ across customer groups. For MANAGE 4.1, it samples live suggestions each week and routes the misses back into its test set. The framework says that prioritising the gaps "is driven by the user’s needs and risk management processes"; the sort order in the script is one choice, not NIST's.

## Version 2.0: the December 2026 draft

On 9 December 2026 NIST released an initial public draft, NIST SP 2400-101.IPD, which it calls the Super Intelligence Risk Management Framework (SI RMF) 2.0. NIST's framework page describes it as "the first update to the 2023 AI RMF" and says it responds to the July 2025 White House AI Action Plan. Comments are open until 8 February 2027.

The draft keeps the four functions, Govern, Map, Measure and Manage, and current and target profiles. Its notes for reviewers say the updates to functions, categories and subcategories "are intended to be backwards compatible with mappings (e.g., crosswalks) and applications (e.g., SI RMF Profiles)". The draft is not final, and the subcategory ids on this page are from AI RMF 1.0. NIST says it plans to revise companion resources, such as the Playbook, once the final version is out.

## The framework and the law

The AI RMF is voluntary, and following it does not by itself show that a system meets a law such as the <Term id="eu-ai-act">EU AI Act</Term>. The work overlaps, though: the Act's high-risk requirements also ask for risk management, testing before deployment and monitoring after it. See [EU AI Act high-risk requirements](/learn/governance/eu-ai-act-high-risk-requirements).

## Further reading

- [NIST AI 100-1, AI RMF 1.0](https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.100-1.pdf) (NIST): section 5 and Tables 1 to 4 (the core), section 6 (profiles)
- [AI RMF Playbook](https://airc.nist.gov/airmf-resources/playbook/) (NIST AI Resource Center)
- [AI Risk Management Framework](https://www.nist.gov/itl/ai-risk-management-framework) (NIST): the framework page, with the 2.0 draft notice
- [NIST SP 2400-101.IPD, SI RMF 2.0 initial public draft](https://doi.org/10.6028/NIST.SP.2400-101.ipd) (NIST)
- Related guides: [NIST AI RMF vs ISO/IEC 42001](/learn/governance/nist-ai-rmf-vs-iso-42001), [What is AI governance?](/learn/governance/what-is-ai-governance), [EU AI Act high-risk requirements](/learn/governance/eu-ai-act-high-risk-requirements), [Agent evals](/learn/testing/agent-evals), [Audit trails for AI agents](/learn/operations/audit-trails-for-agents), [The NIST Generative AI Profile](/learn/governance/nist-generative-ai-profile)
