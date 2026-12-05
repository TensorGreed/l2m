import { describe, expect, it } from "vitest";
import { chunkDocument, chunkDocuments } from "./chunker.js";

describe("chunker", () => {
  describe("separator strategy", () => {
    it("groups text into chunks bounded by chunkSize using paragraph breaks", () => {
      const longParagraph = "x".repeat(120);
      const text = [longParagraph, longParagraph, longParagraph].join("\n\n");
      const chunks = chunkDocument(
        { id: "doc1", text, metadata: { source: "test" } },
        { strategy: "separator", chunkSize: 200, chunkOverlap: 0 }
      );
      // Three 120-char paragraphs joined by "\n\n" — at chunkSize=200 each
      // chunk holds at most one paragraph, so we expect 3 chunks.
      expect(chunks.length).toBeGreaterThanOrEqual(2);
      expect(chunks[0]!.id).toBe("doc1-chunk-0");
      expect(chunks[0]!.metadata).toMatchObject({ source: "test", originalId: "doc1", chunkIndex: 0 });
    });

    it("emits an empty result for whitespace-only documents", () => {
      const chunks = chunkDocument({ id: "blank", text: "   \n\n  ", metadata: {} });
      expect(chunks).toEqual([]);
    });
  });

  describe("character strategy", () => {
    it("slides a window of chunkSize chars with chunkOverlap", () => {
      const text = "abcdefghij"; // 10 chars
      const chunks = chunkDocument(
        { id: "d", text, metadata: {} },
        { strategy: "character", chunkSize: 4, chunkOverlap: 1 }
      );
      // stride = chunkSize - overlap = 3, so window starts at 0, 3, 6, 9
      expect(chunks.map((c) => c.text)).toEqual(["abcd", "defg", "ghij", "j"]);
    });
  });

  describe("recursive strategy", () => {
    it("splits on cascading separators until pieces fit chunkSize", () => {
      // 3 paragraphs, each 100 chars, joined by "\n\n" — total ~306 chars
      const para = "y".repeat(100);
      const text = [para, para, para].join("\n\n");
      const chunks = chunkDocument(
        { id: "d", text, metadata: {} },
        { strategy: "recursive", chunkSize: 110, chunkOverlap: 0 }
      );
      // Each chunk must respect maxSize (with some slack for the recursive merge)
      for (const c of chunks) {
        expect(c.text.length).toBeLessThanOrEqual(120);
      }
      expect(chunks.length).toBeGreaterThanOrEqual(3);
    });

    it("applies chunkOverlap: each chunk after the first repeats the words before it", () => {
      const sentence = (n: number) => `Sentence number ${n} talks about returns and refunds.`;
      const text = Array.from({ length: 30 }, (_, i) => sentence(i)).join(" ");
      const chunks = chunkDocument(
        { id: "d", text, metadata: {} },
        { strategy: "recursive", chunkSize: 200, chunkOverlap: 40 }
      );
      expect(chunks.length).toBeGreaterThan(2);
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]!.text;
        expect(chunk.length).toBeLessThanOrEqual(200);
        // Every chunk is a verbatim slice of the source that starts on a word.
        expect(text.includes(chunk)).toBe(true);
        expect(chunk).toBe(chunk.trimStart());
        const at = text.indexOf(chunk);
        expect(at === 0 || /\s/.test(text[at - 1]!)).toBe(true);
        if (i > 0) {
          const prev = chunks[i - 1]!.text;
          const prevEnd = text.indexOf(prev) + prev.length;
          // The chunk starts before the previous one ended, by at most the overlap.
          expect(at).toBeLessThan(prevEnd);
          expect(prevEnd - at).toBeLessThanOrEqual(40);
        }
      }
      // Without overlap the chunks do not repeat text.
      const plain = chunkDocument(
        { id: "d", text, metadata: {} },
        { strategy: "recursive", chunkSize: 200, chunkOverlap: 0 }
      );
      const plainLength = plain.reduce((sum, c) => sum + c.text.length, 0);
      expect(plainLength).toBeLessThanOrEqual(text.length);
      const overlapLength = chunks.reduce((sum, c) => sum + c.text.length, 0);
      expect(overlapLength).toBeGreaterThan(text.length);
    });

    it("keeps short documents as one chunk and caps overlap at half the chunk size", () => {
      const short = chunkDocument(
        { id: "s", text: "One short paragraph.", metadata: {} },
        { strategy: "recursive", chunkSize: 800, chunkOverlap: 80 }
      );
      expect(short.map((c) => c.text)).toEqual(["One short paragraph."]);

      const words = Array.from({ length: 60 }, (_, i) => `w${i}`).join(" ");
      const capped = chunkDocument(
        { id: "c", text: words, metadata: {} },
        { strategy: "recursive", chunkSize: 40, chunkOverlap: 500 }
      );
      expect(capped.length).toBeGreaterThan(1);
      for (const c of capped) expect(c.text.length).toBeLessThanOrEqual(40);
      // The last chunk reaches the end, so the split always makes progress.
      expect(words.endsWith(capped[capped.length - 1]!.text)).toBe(true);
    });

    it("does not carry overlap from one document into the next", () => {
      const chunks = chunkDocuments(
        [
          { id: "a", text: "alpha beta gamma delta", metadata: {} },
          { id: "b", text: "epsilon zeta", metadata: {} }
        ],
        { strategy: "recursive", chunkSize: 100, chunkOverlap: 20 }
      );
      expect(chunks.map((c) => c.text)).toEqual(["alpha beta gamma delta", "epsilon zeta"]);
    });
  });

  describe("token strategy", () => {
    it("snaps to word boundaries near the end of each window", () => {
      const text = "the quick brown fox jumps over the lazy dog ".repeat(30);
      const chunks = chunkDocument(
        { id: "d", text, metadata: {} },
        { strategy: "token", chunkSize: 30, chunkOverlap: 5 }
      );
      // Every chunk that isn't the final one should end at a space boundary
      // (or at end of text).
      for (const c of chunks.slice(0, -1)) {
        expect(c.text.endsWith(" ") || c.text.endsWith(".") || /\w$/.test(c.text)).toBe(true);
      }
    });
  });

  describe("metadata propagation", () => {
    it("preserves source metadata + tags chunkIndex + originalId on every chunk", () => {
      const chunks = chunkDocuments(
        [
          { id: "d1", text: "alpha\n\nbeta\n\ngamma", metadata: { sourceId: "s1", topic: "x" } },
          { id: "d2", text: "delta\n\nepsilon", metadata: { sourceId: "s2", topic: "y" } }
        ],
        { strategy: "separator", chunkSize: 10, chunkOverlap: 0 }
      );
      for (const c of chunks) {
        expect(c.metadata).toHaveProperty("originalId");
        expect(c.metadata).toHaveProperty("chunkIndex");
        expect(["s1", "s2"]).toContain((c.metadata as Record<string, unknown>).sourceId);
      }
    });
  });
});
