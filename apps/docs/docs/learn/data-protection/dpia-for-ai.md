---
title: "DPIAs for AI: when you need one and how to do it"
sidebarTitle: "DPIAs for AI systems"
description: "When GDPR Article 35 requires a DPIA for an AI system, the nine WP248 criteria, what the assessment must contain, and when to consult the regulator."
level: intermediate
about: dpia
related: [dpia, gdpr, data-controller, data-processor, personal-data, data-minimisation]
---

# DPIAs for AI systems

A <Term id="dpia">data protection impact assessment</Term> (DPIA) is the assessment the <Term id="gdpr">GDPR</Term> requires before processing that "is likely to result in a high risk to the rights and freedoms of natural persons" (Article 35(1)). An AI system can meet that bar on several counts: the European guidelines (WP248 rev.01) list nine criteria, and processing that meets two of them needs a DPIA "in most cases". The DPIA must describe the processing, test its necessity and proportionality, assess the risks to people and set out the measures against them (Article 35(7)). If the DPIA shows a high risk the controller cannot mitigate, it must consult the supervisory authority before starting (Article 36(1), as WP248 reads it).

This page explains general concepts. It is not legal advice.

## Who does it, and when

The duty sits with the <Term id="data-controller">controller</Term>, which carries out the assessment "prior to the processing" (Article 35(1)). It must seek the advice of its data protection officer, where one is designated (Article 35(2)), and, "where appropriate", the views of the people affected or their representatives (Article 35(9)). A <Term id="data-processor">processor</Term> such as a model or hosting vendor must assist with Articles 32 to 36, "taking into account the nature of processing and the information available to the processor" (Article 28(3)(f)).

The guidelines say a DPIA "should be started as early as is practicable in the design of the processing operation even if some of the processing operations are still unknown".

## When an AI system needs a DPIA

Article 35(3) names three cases that always need one:

- (a) "a systematic and extensive evaluation of personal aspects relating to natural persons which is based on automated processing, including profiling, and on which decisions are based that produce legal effects concerning the natural person or similarly significantly affect the natural person";
- (b) processing "on a large scale" of special categories of data (Article 9(1)) or of data on criminal convictions and offences (Article 10);
- (c) "a systematic monitoring of a publicly accessible area on a large scale".

Beyond those, each supervisory authority publishes a list of processing that needs a DPIA (Article 35(4)) and may publish a list that does not (Article 35(5)).

### The nine WP248 criteria

The Article 29 Working Party's *Guidelines on Data Protection Impact Assessment (DPIA)*, WP248 rev.01 (last revised 4 October 2017, endorsed by the EDPB on 25 May 2018), give nine criteria for "likely to result in a high risk" processing. The AI examples in the right column are this page's, not the guidelines'.

| # | WP248 criterion | AI example |
|---|---|---|
| 1 | Evaluation or scoring, including profiling and predicting | A model that rates job applicants or predicts customer churn |
| 2 | Automated decision-making with legal or similar significant effect | A system that approves or rejects loans with no person deciding |
| 3 | Systematic monitoring | Transcribing and analysing every call or chat |
| 4 | Sensitive data or data of a highly personal nature | Health notes in support tickets; private emails fed to a summariser |
| 5 | Data processed on a large scale | A chatbot serving a national customer base |
| 6 | Matching or combining datasets | Joining CRM records, web analytics and call transcripts in one prompt or index |
| 7 | Data concerning vulnerable data subjects | Employees, children, patients |
| 8 | Innovative use or applying new technological or organisational solutions | A new use of a large language model |
| 9 | Processing that prevents people from exercising a right or using a service or a contract | A model that decides who may open an account |

WP248 then says: "In most cases, a data controller can consider that a processing meeting two criteria would require a DPIA to be carried out." It adds that "in some cases, a data controller can consider that a processing meeting only one of these criteria requires a DPIA", and that the more criteria are met, the more likely a DPIA is needed, "regardless of the measures which the controller envisages to adopt".

### A national list: the UK ICO

National lists differ. The UK Information Commissioner's Office, under the UK GDPR, lists "Innovative technology: processing involving the use of innovative technologies, or the novel application of existing technologies (including AI)", which needs a DPIA "where this processing is combined with any of the criteria from the European guidelines". The ICO's AI guidance goes further: "In the vast majority of cases, the use of AI will involve a type of processing likely to result in a high risk to individuals' rights and freedoms". Both ICO pages carry a banner that, after the Data (Use and Access) Act, the guidance "is under review and may be subject to change".

If you decide no DPIA is needed, write down why. The ICO says: "If you do this screening and decide a DPIA is not needed, you should document your decision and the reasons for it, including your DPO's advice."

## What the assessment must contain

Article 35(7) sets the minimum:

1. "a systematic description of the envisaged processing operations and the purposes of the processing, including, where applicable, the legitimate interest pursued by the controller";
2. "an assessment of the necessity and proportionality of the processing operations in relation to the purposes";
3. "an assessment of the risks to the rights and freedoms of data subjects referred to in paragraph 1";
4. "the measures envisaged to address the risks, including safeguards, security measures and mechanisms to ensure the protection of personal data and to demonstrate compliance with this Regulation taking into account the rights and legitimate interests of data subjects and other persons concerned".

The ICO's DPIA guidance turns this into seven steps, from identifying the need to signing off and recording outcomes.

For AI, the ICO's guidance on AI and data protection adds points that a generic template can miss:

- **Describe the data flows**, including "the stages when AI processes and automated decisions may produce effects on individuals", and the system's margins of error.
- **Show the alternatives.** The DPIA "should show evidence of your consideration of less risky alternatives, if any, that achieve the same purpose of the processing, and why you didn't choose them".
- **Record human involvement**: "the degree of any human involvement in the decision-making process and at what stage this takes place".

Necessity is where [data minimisation](/learn/data-protection/data-minimisation-for-llm-apps) comes in.

## Scoring the risks

Recital 90 asks the controller to assess "the particular likelihood and severity of the high risk". The ICO's DPIA guidance uses a three-by-three matrix of likelihood (remote, reasonable possibility, more likely than not) against severity (minimal impact, some impact, serious harm). It also says that harm "must be more than remote, but any significant possibility of very serious harm may still be enough to qualify as a high risk".

You do not have to remove every risk. The ICO: "You may decide that some risks, and even a high risk, are acceptable given the benefits of the processing and the difficulties of mitigation. However, if there is still a high risk, you need to consult the ICO before you can go ahead with the processing."

## Prior consultation (Article 36)

The controller "shall consult the supervisory authority prior to processing" where the DPIA "indicates that the processing would result in a high risk in the absence of measures taken by the controller to mitigate the risk" (Article 36(1)). WP248 reads this as the case where "the residual risks are still high". If the authority is of the opinion that the processing would infringe the GDPR, it gives written advice "within period of up to eight weeks" of the request, extendable by six weeks for complex processing (Article 36(2)).

## Keep it live

Article 35(11) asks for a review, "where necessary", "at least when there is a change of the risk represented by processing operations". WP248 says that "as a matter of good practice, a DPIA should be continuously reviewed and regularly re-assessed". AI systems change risk without a code change: the ICO's AI guidance mentions that the target population can shift, or that "people adjust their behaviour over time in response to the processing itself", which it calls "concept drift".

## Links with the EU AI Act

From 2 December 2027 for Annex III systems (2 August 2028 for Annex I products), deployers of high-risk AI systems "shall use", where applicable, "the information provided under Article 13" by the provider for their DPIA (AI Act Article 26(9)). Where the DPIA already meets part of a fundamental rights impact assessment, the deployer "may ... include cross-references to the relevant sections of that data protection impact assessment or include relevant parts thereof" (Article 27(4), as replaced by Regulation (EU) 2026/1744). See [EU AI Act: provider vs deployer](/learn/governance/eu-ai-act-provider-vs-deployer).

## Worked example: scoring support calls

A company plans to have a speech-to-text model transcribe its support calls and a language model score each agent against a checklist. Team leads use the scores for coaching. The script screens the plan against the WP248 criteria and scores three risks with the ICO matrix, before and after measures. The levels are judgements for this example.

```python
# DPIA screen and risk table for one AI processing operation.
# Screening: GDPR Article 35(3) and the nine WP248 rev.01 criteria.
# Risk levels: the ICO's likelihood x severity matrix. A study aid only.

WP248 = [
    "evaluation or scoring", "automated decision with legal or similar effect",
    "systematic monitoring", "sensitive or highly personal data",
    "large scale", "matching or combining datasets",
    "vulnerable data subjects", "innovative use of technology",
    "prevents exercising a right or using a service or contract",
]

LIKELIHOOD = ["remote", "reasonable possibility", "more likely than not"]
SEVERITY = ["minimal impact", "some impact", "serious harm"]
MATRIX = [  # rows: severity, columns: likelihood (ICO DPIA guidance, step 5)
    ["low", "low", "low"],
    ["low", "medium", "high"],
    ["low", "high", "high"],
]

def level(likelihood, severity):
    return MATRIX[SEVERITY.index(severity)][LIKELIHOOD.index(likelihood)]

def screen(art35_3, criteria):
    unknown = set(criteria) - set(WP248)
    assert not unknown, f"not a WP248 criterion: {unknown}"
    if art35_3:
        return f"DPIA required: Article 35(3)({art35_3})"
    if len(criteria) >= 2:
        return f"DPIA needed in most cases: {len(criteria)} WP248 criteria met"
    return "record why no DPIA is needed (one criterion can still be enough)"

# Hypothetical: an LLM transcribes support calls and scores each agent;
# team leads use the scores for coaching only.
criteria = ["evaluation or scoring", "systematic monitoring",
            "vulnerable data subjects", "innovative use of technology"]
print(screen(art35_3=None, criteria=criteria))

risks = [  # (risk, before measures, measures, after measures)
    ("unfair scores from transcription errors", ("more likely than not", "some impact"),
     "agents see and contest scores; no score from calls under 2 minutes",
     ("reasonable possibility", "minimal impact")),
    ("customers' health details kept in transcripts", ("reasonable possibility", "serious harm"),
     "drop health details before storage; delete transcripts after 30 days",
     ("remote", "serious harm")),
    ("scores reused for pay or dismissal decisions", ("reasonable possibility", "serious harm"),
     "policy forbids it; access logs reviewed",
     ("reasonable possibility", "serious harm")),
]

for name, before, measures, after in risks:
    print(f"- {name}: {level(*before)} -> {level(*after)} ({measures})")

if any(level(*after) == "high" for _, _, _, after in risks):
    print("High risk remains: reduce it, or consult the supervisory authority first (Art. 36(1))")
else:
    print("No high residual risk: sign off, record DPO advice, review on change")
```

Save it as `dpia.py` and run `python3 dpia.py`:

```text
DPIA needed in most cases: 4 WP248 criteria met
- unfair scores from transcription errors: high -> low (agents see and contest scores; no score from calls under 2 minutes)
- customers' health details kept in transcripts: high -> low (drop health details before storage; delete transcripts after 30 days)
- scores reused for pay or dismissal decisions: high -> high (policy forbids it; access logs reviewed)
High risk remains: reduce it, or consult the supervisory authority first (Art. 36(1))
```

WP248 says vulnerable data subjects "may include" employees, because of the power imbalance. The third risk stays high because a policy alone does not make reuse less likely: the team can stop keeping per-agent scores after coaching, or consult the authority. If the scores ever feed pay or dismissal decisions, Article 35(3)(a) may apply directly.

## Templates and what may change

There is no mandatory template under the GDPR. The EDPB adopted a DPIA template on 10 March 2026 and published it on 14 April 2026 for public consultation until 9 June 2026; it says "it is not mandatory for organisations to use the EDPB template" and that controllers can use "the DPIA methodology of their choice".

The Commission's Digital Omnibus proposal, COM(2025) 837, would bring common DPIA lists for the whole EEA, prepared by the EDPB and adopted by the Commission, in place of the lists each national authority sets today, plus a common template and methodology. In their Joint Opinion 2/2026 (adopted 10 February 2026), the EDPB and the EDPS supported the common lists but suggested "entrusting the EDPB exclusively with the preparation and approval" of them. The proposal is not law: the European Parliament's Legislative Observatory lists procedure 2025/0360(COD) as "Awaiting committee decision".

Infringing Articles 25 to 39 can bring fines of up to EUR 10 000 000 or, for an undertaking, 2 % of worldwide annual turnover, whichever is higher (Article 83(4)(a)).

## Further reading

- [Regulation (EU) 2016/679, the General Data Protection Regulation](https://eur-lex.europa.eu/eli/reg/2016/679/oj) (EUR-Lex): Articles 28(3)(f), 35, 36 and 83(4), Recitals 90 and 91
- [Guidelines on Data Protection Impact Assessment, WP248 rev.01](https://ec.europa.eu/newsroom/article29/items/611236) (Article 29 Working Party, endorsed by the EDPB)
- [Data protection impact assessment](https://www.edpb.europa.eu/topics/accountability-and-compliance-tools/data-protection-impact-assessment_en) (EDPB): the template and national DPIA lists
- [Data protection impact assessments](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/accountability-and-governance/data-protection-impact-assessments-dpias/) (ICO, UK GDPR)
- [What are the accountability and governance implications of AI?](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/artificial-intelligence/guidance-on-ai-and-data-protection/what-are-the-accountability-and-governance-implications-of-ai/) (ICO, UK GDPR)
- [EDPB-EDPS Joint Opinion 2/2026 on the Digital Omnibus](https://www.edpb.europa.eu/system/files/2026-02/edpb_edps_jointopinion_202602_digitalomnibus_en.pdf) (EDPB)
- [Regulation (EU) 2024/1689, the Artificial Intelligence Act](https://eur-lex.europa.eu/eli/reg/2024/1689/oj) (EUR-Lex): Article 26(9)
- [Regulation (EU) 2026/1744, the Digital Omnibus on AI](https://eur-lex.europa.eu/eli/reg/2026/1744/oj) (EUR-Lex): the replaced Article 27(4) and the amended Article 113
- Related guides: [GDPR and AI systems](/learn/data-protection/gdpr-for-ai-systems), [Data controller vs processor](/learn/data-protection/data-controller-vs-processor), [Data minimisation for LLM apps](/learn/data-protection/data-minimisation-for-llm-apps), [EU AI Act: provider vs deployer](/learn/governance/eu-ai-act-provider-vs-deployer)
