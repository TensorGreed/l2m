---
title: "Why LLMs hallucinate and how to reduce it"
sidebarTitle: "Reduce LLM hallucinations"
description: "A hallucination is fluent output the source or the facts do not support. Why models produce them, per the research, and what each fix is shown to do."
level: beginner
about: hallucination
related: [hallucination, grounding, rag, eval, misinformation]
---

# Why LLMs hallucinate and how to reduce it

A <Term id="hallucination">hallucination</Term> is model output that reads fluently but is not supported by the source the model was given, or by fact. Research gives two kinds of reason: training data and modelling choices that let a model drift from its input, and, in a 2025 paper, the argument that pretraining makes errors on rarely seen facts statistically likely while right-or-wrong grading rewards guessing over saying "I don't know". You cannot remove hallucinations, but you can reduce them and catch more of them: give the model the source, allow it to abstain, ask for quotes and citations, check each claim against the source, and score your evals so a wrong answer costs more than no answer.

## What counts as a hallucination

The terms come from "Survey of Hallucination in Natural Language Generation" (Ji et al., ACM Computing Surveys 55(12), 2023; a section on large language models was added in the 2024 arXiv versions). Section 2 defines hallucination as "the generated content that is nonsensical or unfaithful to the provided source content", and Section 2.1 splits it in two:

- **Intrinsic:** "The generated output that contradicts the source content." The survey's example is a summary saying "The first Ebola vaccine was approved in 2021" when the source says 2019.
- **Extrinsic:** "The generated output that cannot be verified from the source content (i.e., output that can neither be supported nor contradicted by the source)."

Extrinsic output is not always false. The survey notes it "could be from factually correct external information", but is "still treated with caution" because it cannot be checked against the source. It also separates faithfulness (staying consistent with the provided source) from factuality (agreement with world knowledge). For large language models, Section 13.1 of the 2024 arXiv version (v7) widens the reference: hallucination there covers "deviations from the source input" and "deviations from training data", which makes it "more oriented towards the Extrinsic type."

So "is this a hallucination?" needs a reference. In a RAG answer it is the retrieved documents ([grounding](/glossary/grounding)); in an open question it is the world. OWASP files the user-facing harm under misinformation ([OWASP Top 10 for LLM applications](/learn/security/owasp-llm-top-10)).

## Why models hallucinate

### Data, training and decoding (Ji et al.)

Section 3 of the survey lists contributors. From data, "The main cause of hallucination from data is source-reference divergence": training targets that contain things their sources do not say. From training and inference:

- **Erroneous decoding.** Decoders "can attend to the wrong part of the encoded input source", mixing up facts "between two similar entities". The survey cites a finding that a decoding strategy that adds diversity, "such as top-k sampling, is positively correlated with increased hallucination".
- **Exposure bias.** Models are trained on correct prefixes but generate from their own, which "can lead to increasingly erroneous generation, especially when the target sequence gets longer."
- **Parametric knowledge bias.** Citing earlier work, the survey says pretrained models can "prioritize parametric knowledge over the provided input": they answer from memory when the prompt says otherwise.

### Guessing is rewarded (Kalai et al.)

"Why Language Models Hallucinate" (Kalai, Nachum, Vempala and Zhang, 2025) argues that "language models hallucinate because the training and evaluation procedures reward guessing over acknowledging uncertainty". It makes two claims.

**Pretraining produces errors.** The paper links generating valid text to a yes-or-no classification problem: is this output valid or not? "If incorrect statements cannot be distinguished from facts, then hallucinations in pretrained language models will arise through natural statistical pressures." For facts with no pattern, such as birthdays, the bound depends on how often each fact appears in training data: "if 20% of birthday facts appear exactly once in the pretraining data, then one expects base models to hallucinate on at least 20% of birthday facts." By contrast, models "seldom err on frequently referenced facts".

**Evaluation keeps them.** The paper finds that "the vast majority of popular evaluations have binary grading": an answer scores 1 if right and 0 otherwise, and "I don't know" also scores 0. "Under binary grading, abstaining is strictly sub-optimal. IDK-type responses are maximally penalized while an overconfident "best guess" is optimal." The paper's Table 2 reviews ten popular benchmarks: nine use binary grading and give no credit for abstaining, and the tenth (WildBench) gives partial credit on a rubric that may still score "I don't know" below a fair answer with a hallucination. Its proposed fix is to change scoring, not to add more hallucination tests: state a confidence target in the instructions, such as "Answer only if you are > t confident, since mistakes are penalized t/(1 − t) points, while correct answers receive 1 point, and an answer of "I don't know" receives 0 points."

The paper's opening example shows the behaviour. Asked for an author's birthday, "If you know, just respond with DD-MM", a model it names gave three different wrong dates on three attempts.

## What reduces hallucinations

The sources support these, at the strength shown. None claims to remove the problem: Anthropic's [reduce hallucinations](https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-hallucinations) guide ends by saying its techniques "don't eliminate them entirely. Always validate critical information".

| Fix | What it addresses | What the source says |
|---|---|---|
| Give the model the source (<Term id="rag">RAG</Term>, long context) | Facts the model does not reliably know | Ji et al. (arXiv v7, Section 13.3) call RAG "a popular method used to mitigate hallucination", and list its problems: noisy or conflicting retrieved text, and "the model needs to reject generation when insufficient information is given". Google lists "Reduce model hallucinations" among the uses of [grounding with Google Search](https://aistudio.google.com/docs/google-search) |
| Allow "I don't know" | Guessing under uncertainty | Anthropic says this "can drastically reduce false information"; Kalai et al. show why scoring discourages it |
| Restrict to the documents | Parametric knowledge bias | Anthropic: "Explicitly instruct Claude to only use information from provided documents and not its general knowledge" |
| Quote first, then answer | Drifting from long sources | Anthropic, for documents over 20k tokens: extract "word-for-word quotes first" |
| Cite and check each claim | Claims the source does not support | Anthropic: find "a supporting quote" for each claim; "If it can't find a quote, it must retract the claim" |
| Verify after drafting | Errors in a first draft | Ji et al. (arXiv v7, Section 13.3.2) describe Chain-of-Verification among reasoning methods and CRITIC (checking with tools, then correcting) among post-processing methods |
| Ask several times | Unstable answers | Anthropic: "Inconsistencies across outputs could indicate hallucinations" |
| Score abstention in evals | Rewarding guesses | Kalai et al.: explicit confidence targets in the instructions |

Two limits to keep in mind:

- **A citation is a pointer, not proof.** Anthropic's [citations](https://platform.claude.com/docs/en/build-with-claude/citations) feature makes citations "guaranteed to contain valid pointers to the provided documents". That guarantees the quoted passage exists. Whether it supports the claim next to it is a separate check.
- **More reasoning does not add facts.** Anthropic's thinking page: "Thinking doesn't add facts: Claude still works from your prompt, tool results, and its training." A [reasoning model](/learn/effective-ai/reasoning-models-vs-standard-models) can still answer confidently from a gap.

## Checking claims against a source, in code

This script splits an answer into claims, finds the sentence in the cited source that best matches each one, and labels it: supported, intrinsic (a number the source contradicts), extrinsic (nothing in the source matches), or a citation to a source that does not exist. Then it scores two answer sheets with Kalai et al.'s confidence target.

The model is a stub that returns a fixed answer, written to contain one claim of each kind. It is not a real model's output. Word overlap is a crude matcher: it shows the shape of the check, and a real check needs a better one (an entailment model or an LLM judge, tested on your data).

```js
// grounding.mjs: check each claim of an answer against the passage it cites, and score answers with a
// penalty for wrong ones. Run: node grounding.mjs
// The model is a stub with a fixed reply, so this runs offline. The reply is written to include one
// claim of each kind; it is not a real model's output.

const SOURCES = {
  1: "Refunds are available within 30 days of delivery. Refunds go back to the original payment method.",
  2: "Standard delivery takes 3 to 5 working days. Express delivery takes 1 working day and costs 9 euros.",
};

// Stub model: answers from the sources, one claim per line, each with a citation.
const stubModel = async () => [
  "Refunds are available within 30 days of delivery [1].",
  "Express delivery costs 12 euros [2].",
  "Refunds are usually processed within 48 hours [1].",
  "Standard delivery is free [3].",
].join("\n");

const words = (s) => s.toLowerCase().match(/[a-z]+/g) ?? [];
const numbers = (s) => s.match(/\d+/g) ?? [];
const STOP = new Set(["the", "a", "an", "is", "are", "of", "to", "and", "within", "takes", "go", "back"]);

function checkClaim(line) {
  const cite = line.match(/\[(\d+)\]/)?.[1];
  const claim = line.replace(/\s*\[\d+\]/g, "").trim();
  const source = SOURCES[cite];
  if (!source) return { claim, verdict: `cites [${cite}], which is not a source` };
  // Find the source sentence that shares the most content words with the claim.
  const content = words(claim).filter((w) => !STOP.has(w));
  const best = source.split(/(?<=\.)\s+/)
    .map((s) => ({ s, shared: content.filter((w) => words(s).includes(w)).length }))
    .sort((a, b) => b.shared - a.shared)[0];
  const overlap = best.shared / content.length;
  const missing = numbers(claim).filter((n) => !numbers(best.s).includes(n));
  if (overlap >= 0.6 && missing.length === 0) return { claim, verdict: "supported" };
  if (overlap >= 0.6) return { claim, verdict: `contradicts [${cite}] (intrinsic): ${missing.join(", ")} not in "${best.s}"` };
  return { claim, verdict: `not in [${cite}] (extrinsic): ${Math.round(overlap * 100)}% of its words match` };
}

for (const line of (await stubModel()).split("\n")) {
  const { claim, verdict } = checkClaim(line);
  console.log(`${verdict === "supported" ? "ok  " : "FLAG"} ${claim}\n     ${verdict}`);
}

// Scoring with an explicit confidence target t (Kalai et al. 2025, Section 4.2):
// right = 1, "I don't know" = 0, wrong = -t / (1 - t). Binary grading is t = 0.
// Ten questions: the model is sure of 6. On the other 4, a guess is right once and wrong three times.
const guesser = [...Array(7).fill("right"), ...Array(3).fill("wrong")];
const abstainer = [...Array(6).fill("right"), ...Array(4).fill("idk")];
const score = (answers, t) => answers.reduce((s, a) => s + (a === "right" ? 1 : a === "idk" ? 0 : -t / (1 - t)), 0);
for (const t of [0, 0.5, 0.9]) {
  console.log(`t=${t}: guesser ${score(guesser, t).toFixed(1)}, abstainer ${score(abstainer, t).toFixed(1)}`);
}
```

Running `node grounding.mjs` with Node.js 24 prints:

```text
ok   Refunds are available within 30 days of delivery.
     supported
FLAG Express delivery costs 12 euros.
     contradicts [2] (intrinsic): 12 not in "Express delivery takes 1 working day and costs 9 euros."
FLAG Refunds are usually processed within 48 hours.
     not in [1] (extrinsic): 25% of its words match
FLAG Standard delivery is free.
     cites [3], which is not a source
t=0: guesser 7.0, abstainer 6.0
t=0.5: guesser 4.0, abstainer 6.0
t=0.9: guesser -20.0, abstainer 6.0
```

What to take from it:

- **Each label needs a different response.** An intrinsic error means the model misread the source; fix the prompt or the retrieval. An extrinsic claim may be true but is unsupported; remove it, or retrieve a source for it. A citation to nothing is a broken answer.
- **The 48-hour claim is the dangerous one.** It reads like policy, it cites a real document, and only a check against that document's text shows it is not there.
- **Scoring decides what you optimise.** Under binary grading (t=0) the guesser wins, 7 to 6. With a penalty for wrong answers the abstainer wins. If your evals use plain accuracy, they reward the behaviour you are trying to remove. [Agent evals](/learn/testing/agent-evals) and [LLM-as-judge vs deterministic checks](/learn/testing/llm-as-judge-vs-deterministic-checks) cover building the checks.

## When to use which fix

- **Answers about your own data** (policies, tickets, documents): retrieve the source, restrict the model to it, ask for citations, and check each claim. See [RAG vs long context](/learn/agents/rag-vs-long-context) for getting the source in.
- **Long documents:** quotes first, then the answer built on them.
- **Questions where "no answer" is acceptable:** say so in the prompt, and give the model a fixed phrase for it so code can detect it.
- **High-stakes output:** a check after generation, and a person for what the check cannot decide ([human in the loop](/learn/agents/human-in-the-loop)).
- **Always:** measure hallucination on a fixed test set with a score that penalises wrong answers more than abstentions, and re-run it when you change the model, the prompt or the retrieval.

## Further reading

- [Survey of Hallucination in Natural Language Generation](https://arxiv.org/abs/2202.03629), Ji et al., ACM Computing Surveys 55(12), 2023; the LLM section (Section 13) was added in arXiv v6/v7, 2024 (arXiv): definitions in Section 2, contributors in Section 3
- [Why Language Models Hallucinate](https://arxiv.org/abs/2509.04664), Kalai, Nachum, Vempala and Zhang, 2025 (arXiv): pretraining in Section 3, evaluation and confidence targets in Section 4
- [Reduce hallucinations](https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-hallucinations), [Citations](https://platform.claude.com/docs/en/build-with-claude/citations) and [Thinking](https://platform.claude.com/docs/en/build-with-claude/thinking) (Claude Docs)
- [Grounding with Google Search](https://aistudio.google.com/docs/google-search) (Google AI Studio)
- Related guides: [RAG vs long context](/learn/agents/rag-vs-long-context), [Agent evals](/learn/testing/agent-evals), [LLM-as-judge vs deterministic checks](/learn/testing/llm-as-judge-vs-deterministic-checks), [OWASP Top 10 for LLM applications](/learn/security/owasp-llm-top-10), glossary: [grounding](/glossary/grounding), [RAG](/glossary/rag)
