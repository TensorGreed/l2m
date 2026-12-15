---
title: "What is a token in an LLM? Tokens explained"
sidebarTitle: "What is a token?"
description: "A token is the unit a language model reads and writes. How tokenizers split text into ids, why counts differ by model, and how to count before you send."
level: beginner
about: token-llm
related: [token-llm, tokenizer, context-window, prompt-caching, budget]
---

# What is a token in an LLM?

A <Term id="token-llm">token</Term> is the unit a language model reads and writes: a piece of text that may be a whole word, part of a word, a single character or a punctuation mark. A <Term id="tokenizer">tokenizer</Term> splits your text into tokens and turns each one into an integer id; the model only ever sees the ids. Prices, the size of the <Term id="context-window">context window</Term> and the maximum length of an answer are all measured in tokens, not words. Different models can use different tokenizers, so the same text can be a different number of tokens on different models.

## Tokens are not words

OpenAI's help article puts it this way: "Tokens are the units that OpenAI models use to process text. A token can represent a character, part of a word, a whole word, or punctuation. Spaces also affect how text is divided into tokens." It adds: "A token count is not the same as a word count."

The same article gives three rough estimates, and labels them as being for English text:

- "1 token is approximately 4 characters."
- "1 token is approximately three-quarters of a word."
- "100 tokens are approximately 75 words."

The caveat follows straight after: "These are estimates, not exact counts. Sentence and paragraph lengths vary, and other languages can have different relationships between characters, words, and tokens." Use these numbers to guess the size of a prompt, never to decide whether it fits a limit.

Small details change the split. The article's example: "red, Red, and  red do not contain identical text: the last example includes a leading space. An encoding can represent them differently." A tokenizer works on exact characters, so capital letters, leading spaces and unusual spellings can all produce different tokens.

## Tokenizers and token ids

A tokenizer has a fixed vocabulary: a list of text pieces, each with a number. Encoding turns text into a list of those numbers; decoding turns the numbers back into text. A model is trained with one tokenizer and only understands ids from that vocabulary.

One way to build the vocabulary is byte pair encoding (BPE), a compression algorithm that Sennrich, Haddow and Birch applied to machine translation in 2015, to encode rare and unknown words "as sequences of subword units" ([arXiv 1508.07909](https://arxiv.org/abs/1508.07909)). OpenAI's open-source tokenizer, tiktoken, describes itself as "a fast BPE tokeniser for use with OpenAI's models", and its README lists the properties that make BPE useful ([tiktoken README](https://github.com/openai/tiktoken)):

1. "It's reversible and lossless, so you can convert tokens back into the original text"
2. "It works on arbitrary text, even text that is not in the tokeniser's training data"
3. "It compresses the text: the token sequence is shorter than the bytes corresponding to the original text."
4. "It attempts to let the model see common subwords."

For the fourth point, the README's example is the English ending "ing": BPE encodings "will often split "encoding" into tokens like "encod" and "ing"".

Training a byte-level BPE tokenizer is a simple loop. Start with one token per byte. Count which pair of neighbouring tokens appears most often in a training text, add that pair to the vocabulary as a new token, replace it everywhere, and repeat. Common words end up as one token; rare words are spelled out from smaller pieces. Nothing is ever unknown, because any text can fall back to single bytes.

## A toy BPE tokenizer in code

This script trains a byte pair encoding on three short sentences and then encodes three strings with it. It is a toy: a real tokenizer is trained on far more text and has a much larger vocabulary. The ids below belong to this script only, not to any real model.

```js
// bpe.mjs: a toy byte-pair-encoding tokenizer, trained on three short sentences.
// Not the tokenizer of any real model. Run: node bpe.mjs
const enc = new TextEncoder(), dec = new TextDecoder();

// Start: every byte (0-255) is a token whose id is the byte value.
const vocab = new Map(Array.from({ length: 256 }, (_, i) => [i, [i]]));
const merges = []; // [left id, right id, new id], in the order they were learned

function countPairs(seqs) {
  const counts = new Map();
  for (const s of seqs) for (let i = 0; i < s.length - 1; i++) {
    const key = `${s[i]},${s[i + 1]}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}
function merge(seq, a, b, id) {
  const out = [];
  for (let i = 0; i < seq.length; i++) {
    if (seq[i] === a && seq[i + 1] === b) { out.push(id); i++; } else out.push(seq[i]);
  }
  return out;
}
const show = (id) => JSON.stringify(dec.decode(new Uint8Array(vocab.get(id))));

function train(text, numMerges) {
  // Split before spaces so a token can start with a space but never crosses a word.
  let seqs = text.split(/(?= )/).map((w) => [...enc.encode(w)]);
  for (let n = 0; n < numMerges; n++) {
    const [best, count] = [...countPairs(seqs)].sort((x, y) => y[1] - x[1])[0] ?? [];
    if (!best || count < 2) break;                 // nothing repeats any more
    const [a, b] = best.split(",").map(Number), id = 256 + merges.length;
    vocab.set(id, [...vocab.get(a), ...vocab.get(b)]);
    merges.push([a, b, id]);
    seqs = seqs.map((s) => merge(s, a, b, id));
    console.log(`merge ${merges.length}: ${show(a)} + ${show(b)} -> id ${id} ${show(id)} (seen ${count} times)`);
  }
}

function encode(text) {   // apply the learned merges in the order they were learned
  let ids = [...enc.encode(text)];
  for (const [a, b, id] of merges) ids = merge(ids, a, b, id);
  return ids;
}
const decode = (ids) => dec.decode(new Uint8Array(ids.flatMap((id) => vocab.get(id))));

train("the cat sat on the mat. the cat ate. then the rat sat on the cat.", 10);

for (const text of ["the cat sat", "the hat", "théâtre"]) {
  const ids = encode(text);
  console.log(`\n${JSON.stringify(text)}: ${enc.encode(text).length} bytes -> ${ids.length} tokens`);
  console.log(`  tokens: ${ids.map(show).join(" ")}`);
  console.log(`  ids:    ${ids.join(" ")}`);
  console.log(`  decode: ${JSON.stringify(decode(ids))}`);
}
```

Running `node bpe.mjs` with Node.js 24 prints:

```text
merge 1: "a" + "t" -> id 256 "at" (seen 8 times)
merge 2: "t" + "h" -> id 257 "th" (seen 6 times)
merge 3: "th" + "e" -> id 258 "the" (seen 6 times)
merge 4: " " + "the" -> id 259 " the" (seen 5 times)
merge 5: " " + "c" -> id 260 " c" (seen 3 times)
merge 6: " c" + "at" -> id 261 " cat" (seen 3 times)
merge 7: " " + "s" -> id 262 " s" (seen 2 times)
merge 8: " s" + "at" -> id 263 " sat" (seen 2 times)
merge 9: " " + "o" -> id 264 " o" (seen 2 times)
merge 10: " o" + "n" -> id 265 " on" (seen 2 times)

"the cat sat": 11 bytes -> 3 tokens
  tokens: "the" " cat" " sat"
  ids:    258 261 263
  decode: "the cat sat"

"the hat": 7 bytes -> 4 tokens
  tokens: "the" " " "h" "at"
  ids:    258 32 104 256
  decode: "the hat"

"théâtre": 9 bytes -> 8 tokens
  tokens: "th" "�" "�" "�" "�" "t" "r" "e"
  ids:    257 195 169 195 162 116 114 101
  decode: "théâtre"
```

What the output shows:

- **Frequent text becomes few tokens.** "the cat sat" appears in the training text, so 11 bytes become 3 tokens.
- **The space belongs to the token.** " cat" (with a leading space) and "cat" would be different tokens, which is why the OpenAI article warns about leading spaces.
- **Unseen words still encode.** "hat" never appears in the training text. It falls back to "h" plus the learned "at", and the decode is exact.
- **Text the tokenizer was not trained on costs more.** "théâtre" is 7 characters but 8 tokens, because "é" and "â" each take two bytes in UTF-8 and this tokenizer never learned to merge them. A single byte of a two-byte character is not valid text on its own, so it prints as "�"; decoding all the ids together gives the word back. This is the same effect behind the caveat that other languages relate characters and tokens differently.

## Why the count differs by model

The vocabulary, the training text and the splitting rules differ from one tokenizer to the next, so the same text gives different tokens and different ids. tiktoken ships several named encodings, such as `o200k_base` and `cl100k_base`, and `tiktoken.encoding_for_model(...)` picks the one that matches an OpenAI model. OpenAI's article says "Token IDs also depend on the encoding. Do not assume that an example token ID applies to every model."

Counts can change within one provider too. Anthropic's token counting page says "Claude 4.7 and later models and Claude Mythos Preview use a newer tokenizer. The same input text produces approximately 30 percent more tokens than on earlier models." Its advice: "Recount prompts against the model you plan to use rather than reusing counts measured against earlier models."

This matters when you compare prices. OpenAI's article notes that "A lower price per million tokens does not necessarily produce a lower total cost: models can tokenize the same text differently and generate different amounts of output or reasoning."

## What is counted in tokens

For text, the limits and prices of a model call are measured in tokens:

- **Input tokens**: everything you send, which includes the system prompt, the conversation history, retrieved documents and tool definitions, not only the user's question.
- **Output tokens**: everything the model generates. The OpenAI article lists cached input tokens (reused through <Term id="prompt-caching">prompt caching</Term>) and reasoning tokens as their own categories, and says reasoning tokens "count toward output usage and are billed as output tokens" even though you do not see them as answer text.
- **Prices**: "Input, cached input, and output tokens can have different prices."
- **The context window**: "The context window limits the tokens a model can work with in a request."
- **Rate limits**: Anthropic's, for example, "are measured in requests per minute (RPM), input tokens per minute (ITPM), and output tokens per minute (OTPM)" ([Rate limits](https://platform.claude.com/docs/en/api/rate-limits)).
- **The output limit**: a request parameter caps the answer length, such as `max_output_tokens` in OpenAI's Responses API or `max_tokens` in Anthropic's Messages API.

Because each call's input includes the conversation so far, a long conversation or a long tool list is counted as input again on every turn (prompt caching can lower the price of the repeated part). [Controlling LLM and agent costs](/learn/operations/llm-cost-control) covers budgets and caps, and [RAG vs long context](/learn/agents/rag-vs-long-context) covers the choice between retrieving a few passages and pasting whole documents.

## How to count tokens before sending

A word count or the four-characters rule is fine for a rough idea. For a decision, count with the model's own tokenizer:

- **Plain text with an OpenAI model**: tiktoken, with the encoding for your model. The OpenAI article warns that "A plain-text token count does not necessarily include all tokens in an API request. Message structure, tools, schemas, images, and files can affect the full input count."
- **A whole OpenAI Responses request**: the input-token counting endpoint, `POST /v1/responses/input_tokens`. The article says it "is free and does not consume your model's normal inference quota".
- **A whole Anthropic Messages request**: `POST /v1/messages/count_tokens` takes the same input as a message request, including the system prompt, tools, images and PDFs, and returns `input_tokens`. Anthropic's page says it is "free to use" but has its own requests-per-minute limits, and that "The token count is an **estimate**" that can differ from the real call by a small amount.

The examples on Anthropic's page show how fast structure adds up: a one-line system prompt and "Hello, Claude" come to 14 input tokens, while a one-line question with a single small weather tool comes to 403. Tool definitions sit in the input on every call.

After a call, read the usage the API returns (input and output token counts) rather than your estimate. That is what you are billed for.

## Further reading

- [Understanding and counting tokens](https://help.openai.com/en/articles/4936856-what-are-tokens-and-how-to-count-them) (OpenAI Help Center)
- [tiktoken README](https://github.com/openai/tiktoken) (GitHub, openai/tiktoken)
- [Token counting](https://platform.claude.com/docs/en/build-with-claude/token-counting) (Claude Docs)
- [Neural Machine Translation of Rare Words with Subword Units](https://arxiv.org/abs/1508.07909), Sennrich, Haddow and Birch (arXiv)
- Related guides: [Controlling LLM and agent costs](/learn/operations/llm-cost-control), [RAG vs long context](/learn/agents/rag-vs-long-context), [Prompt engineering vs context engineering](/learn/effective-ai/prompt-engineering-vs-context-engineering), [System prompt vs user prompt](/learn/effective-ai/system-prompt-vs-user-prompt), glossary: [context window](/glossary/context-window), [token](/glossary/#token-llm)
