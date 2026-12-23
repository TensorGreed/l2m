/**
 * An incremental `text/event-stream` parser that follows the WHATWG HTML "Server-sent events" parsing rules
 * (section 9.2.6, "Interpreting an event stream"):
 *
 * - a line ends with CRLF, a lone LF or a lone CR (a CR at the end of one chunk and an LF at the start of the next
 *   are one line end);
 * - one leading U+FEFF BOM of the stream is ignored;
 * - a line that starts with a colon is a comment;
 * - the field name is the text before the first colon, and the value is the text after it with at most one leading
 *   U+0020 space removed (a line without a colon is a field with an empty value);
 * - `data` lines append their value and a LF to the data buffer; a blank line dispatches the event with the final
 *   LF removed, or dispatches nothing when the data buffer is empty;
 * - `event` sets the event type (`message` when unset), `id` sets the last event ID unless it holds U+0000, and
 *   `retry` sets the reconnection time when it is only ASCII digits; other fields are ignored.
 *
 * The spec discards an event the stream ends in the middle of; `end({ dispatchIncomplete: true })` dispatches it for
 * callers that have always accepted a final event without its blank line.
 */

export interface SseEvent {
  /** The `event` field, `message` when the event set none. */
  type: string;
  /** The `data` lines joined with LF. */
  data: string;
  /** The last event ID: the most recent `id` field of the stream so far (it carries over to later events). */
  lastEventId: string;
  /** The `id` field of this event itself, when it had one. */
  id?: string;
  /** The event's lines as received, joined with LF, when the parser was made with `keepRaw`. */
  raw?: string;
}

export interface SseParserOptions {
  /** Keep each event's raw lines (`SseEvent.raw`). */
  keepRaw?: boolean;
}

export class SseParser {
  /** The line still arriving, in the pieces it came in (joined once its line end arrives, so tiny chunks stay linear). */
  private partial: string[] = [];
  private partialLength = 0;
  private bomChecked = false;
  /** The previous chunk ended with CR: an LF at the start of the next one belongs to the same line end. */
  private pendingCr = false;
  private data = "";
  private eventType = "";
  private eventId: string | undefined;
  private lastId = "";
  private rawLines: string[] = [];
  private readonly keepRaw: boolean;
  /** The reconnection time a `retry` field set, in milliseconds. */
  retryMs: number | undefined;

  constructor(options: SseParserOptions = {}) {
    this.keepRaw = options.keepRaw === true;
  }

  /** Characters held for an event still arriving (its partial line and data so far), for callers that cap them. */
  get pendingLength(): number {
    return this.partialLength + this.data.length;
  }

  /** Feed decoded text; returns the events it completed, in order. */
  push(chunk: string): SseEvent[] {
    let text = chunk;
    if (!this.bomChecked && text.length > 0) {
      this.bomChecked = true;
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    if (this.pendingCr && text.length > 0) {
      this.pendingCr = false;
      if (text.charCodeAt(0) === 0x0a) text = text.slice(1);
    }
    if (text.length === 0) return [];
    const events: SseEvent[] = [];
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code !== 0x0a && code !== 0x0d) continue;
      const piece = text.slice(start, index);
      const line = this.partial.length > 0 ? this.partial.join("") + piece : piece;
      this.partial = [];
      this.partialLength = 0;
      if (code === 0x0d) {
        if (index + 1 < text.length) {
          if (text.charCodeAt(index + 1) === 0x0a) index += 1;
        } else {
          this.pendingCr = true;
        }
      }
      start = index + 1;
      const event = this.processLine(line);
      if (event) events.push(event);
    }
    if (start < text.length) {
      this.partial.push(start === 0 ? text : text.slice(start));
      this.partialLength += text.length - start;
    }
    return events;
  }

  /**
   * The stream ended. A final line without a line end is still a line; the event it belongs to is discarded, as the
   * spec says, unless `dispatchIncomplete` is set.
   */
  end(options: { dispatchIncomplete?: boolean } = {}): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.partial.length > 0) {
      const line = this.partial.join("");
      this.partial = [];
      this.partialLength = 0;
      const event = this.processLine(line);
      if (event) events.push(event);
    }
    if (options.dispatchIncomplete) {
      const event = this.dispatch();
      if (event) events.push(event);
    } else {
      this.resetEvent();
    }
    return events;
  }

  private processLine(line: string): SseEvent | undefined {
    if (line.length === 0) return this.dispatch();
    if (this.keepRaw) this.rawLines.push(line);
    if (line.charCodeAt(0) === 0x3a) return undefined;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.charCodeAt(0) === 0x20) value = value.slice(1);
    switch (field) {
      case "event":
        this.eventType = value;
        break;
      case "data":
        this.data += `${value}\n`;
        break;
      case "id":
        if (!value.includes("\u0000")) {
          this.lastId = value;
          this.eventId = value;
        }
        break;
      case "retry":
        if (/^[0-9]+$/.test(value)) this.retryMs = Number(value);
        break;
      default:
        break;
    }
    return undefined;
  }

  private dispatch(): SseEvent | undefined {
    if (this.data.length === 0) {
      this.resetEvent();
      return undefined;
    }
    const event: SseEvent = {
      type: this.eventType || "message",
      data: this.data.endsWith("\n") ? this.data.slice(0, -1) : this.data,
      lastEventId: this.lastId,
      ...(this.eventId !== undefined ? { id: this.eventId } : {}),
      ...(this.keepRaw ? { raw: this.rawLines.join("\n") } : {})
    };
    this.resetEvent();
    return event;
  }

  private resetEvent(): void {
    this.data = "";
    this.eventType = "";
    this.eventId = undefined;
    this.rawLines = [];
  }
}

/** Parse a whole `text/event-stream` body at once (the final event is dispatched even without its blank line). */
export function parseSseText(text: string, options: SseParserOptions = {}): SseEvent[] {
  const parser = new SseParser(options);
  return [...parser.push(text), ...parser.end({ dispatchIncomplete: true })];
}
