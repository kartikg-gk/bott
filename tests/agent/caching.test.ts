import { describe, expect, it } from "vitest";
import { z } from "zod";
import { SUMMARY_PREFIX } from "../../src/agent/budget.ts";
import { anthropicProvider } from "../../src/agent/providers/anthropic.ts";
import { warmSeconds } from "../../src/agent/providers/caching.ts";
import { openAICompatibleProvider } from "../../src/agent/providers/openai.ts";
import type { FetchFn, ProviderRequest } from "../../src/agent/providers/types.ts";
import { RECAP_CHARS, RECAP_TURNS, recap } from "../../src/agent/recap.ts";
import type { ToolSpec } from "../../src/agent/tools.ts";
import { emptyUsage, type TranscriptEntry, textOf } from "../../src/agent/transcript.ts";

const readTool: ToolSpec = {
  name: "read_file",
  description: "Read a file",
  input: z.object({ path: z.string() }),
  readOnly: true,
  run: async () => ({ content: [] }),
};

const user = (text: string): TranscriptEntry => ({
  role: "user",
  content: [{ type: "text", text }],
});
const bot = (text: string, extra: TranscriptEntry["content"] = []): TranscriptEntry => ({
  role: "assistant",
  content: [...(text ? [{ type: "text" as const, text }] : []), ...extra],
  model: "m",
  usage: emptyUsage(),
  stop: extra.length ? "tool_calls" : "end",
});
const toolResult = (text: string): TranscriptEntry => ({
  role: "tool",
  callId: "c1",
  name: "read_file",
  content: [{ type: "text", text }],
  isError: false,
});

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "test-model",
    system: "Be brief.",
    messages: [user("hi")],
    tools: [readTool],
    signal: new AbortController().signal,
    cacheKey: "conversation-1",
    ...overrides,
  };
}

/** A fetch that keeps the request body and answers with `stream`. */
function capture(stream: string) {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn: FetchFn = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { fetchFn, bodies };
}

const ANTHROPIC_DONE =
  'data: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":3}}}\n\n' +
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n';

async function drain(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

describe("how long a provider's prompt cache stays warm", () => {
  it("follows each provider's documented lifetime", () => {
    expect(warmSeconds("anthropic", "claude-opus-5-5")).toBe(300);
    expect(warmSeconds("openai", "gpt-5.5")).toBe(300);
    expect(warmSeconds("openrouter", "openai/gpt-5.5")).toBe(1800);
    expect(warmSeconds("openrouter", "anthropic/claude-sonnet-5-5")).toBe(300);
    expect(warmSeconds("openrouter", "google/gemini-3-pro")).toBe(300);
  });

  it("falls back to the shortest common lifetime for anything unknown", () => {
    expect(warmSeconds("somewhere", "m")).toBe(300);
    expect(warmSeconds(null, null)).toBe(300);
  });
});

describe("anthropic cache breakpoints", () => {
  it("marks the system text and the newest message, leaving tools before both", async () => {
    const { fetchFn, bodies } = capture(ANTHROPIC_DONE);
    const provider = anthropicProvider({ apiKey: "k", fetch: fetchFn });
    await drain(
      provider.stream(
        request({
          messages: [
            user("read a.txt"),
            bot("", [{ type: "call", id: "c1", name: "read_file", input: { path: "a.txt" } }]),
            toolResult("contents"),
          ],
        }),
      ),
    );
    const body = bodies[0] as {
      tools: Record<string, unknown>[];
      system: Record<string, unknown>[];
      messages: { role: string; content: Record<string, unknown>[] }[];
    };
    // The API reads tools, then system, then messages, so the system mark covers the tools too.
    expect(body.tools.some((t) => "cache_control" in t)).toBe(false);
    expect(body.system.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
    const last = body.messages.at(-1);
    expect(last?.content.at(-1)).toMatchObject({
      type: "tool_result",
      cache_control: { type: "ephemeral" },
    });
    // Only the newest message carries a mark, so marks never exceed the four allowed.
    const marked = body.messages.flatMap((m) => m.content).filter((b) => "cache_control" in b);
    expect(marked).toHaveLength(1);
  });

  it("puts no breakpoints on a request that asks for no caching", async () => {
    const { fetchFn, bodies } = capture(ANTHROPIC_DONE);
    const provider = anthropicProvider({ apiKey: "k", fetch: fetchFn });
    await drain(provider.stream(request({ cacheKey: undefined })));
    expect(JSON.stringify(bodies[0])).not.toContain("cache_control");
  });

  it("keeps the newest cache reads and writes the stream reports", async () => {
    const stream =
      'data: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":3,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}\n\n' +
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2,"cache_read_input_tokens":900,"cache_creation_input_tokens":40}}\n\n';
    const { fetchFn } = capture(stream);
    const events = await drain(
      anthropicProvider({ apiKey: "k", fetch: fetchFn }).stream(request()),
    );
    const end = events.at(-1) as { entry: { usage: unknown } };
    expect(end.entry.usage).toEqual({ input: 3, output: 2, cacheRead: 900, cacheWrite: 40 });
  });
});

const OPENAI_DONE = (usage: string) =>
  `data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":${usage}}\n\ndata: [DONE]\n\n`;

describe("openai-compatible caching", () => {
  it("records cache writes OpenRouter reports beside cache reads", async () => {
    const { fetchFn } = capture(
      OPENAI_DONE(
        '{"prompt_tokens":100,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":60,"cache_write_tokens":30}}',
      ),
    );
    const provider = openAICompatibleProvider({
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      id: "openrouter",
      fetch: fetchFn,
    });
    const end = (await drain(provider.stream(request()))).at(-1) as { entry: { usage: unknown } };
    expect(end.entry.usage).toEqual({ input: 100, output: 5, cacheRead: 60, cacheWrite: 30 });
  });

  it("asks OpenRouter to cache Claude models and to keep a conversation on one provider", async () => {
    const { fetchFn, bodies } = capture(OPENAI_DONE('{"prompt_tokens":1,"completion_tokens":1}'));
    const provider = openAICompatibleProvider({
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      id: "openrouter",
      fetch: fetchFn,
    });
    await drain(provider.stream(request({ model: "anthropic/claude-sonnet-5-5" })));
    await drain(provider.stream(request({ model: "openai/gpt-5.5" })));
    expect(bodies[0]).toMatchObject({
      cache_control: { type: "ephemeral" },
      session_id: "conversation-1",
    });
    expect(bodies[1]?.cache_control).toBeUndefined();
    expect(bodies[1]?.session_id).toBe("conversation-1");
  });

  it("sends none of OpenRouter's fields to OpenAI itself", async () => {
    const { fetchFn, bodies } = capture(OPENAI_DONE('{"prompt_tokens":1,"completion_tokens":1}'));
    const provider = openAICompatibleProvider({
      apiKey: "k",
      baseUrl: "https://example.test/v1",
      id: "openai",
      fetch: fetchFn,
    });
    await drain(provider.stream(request({ model: "gpt-5.5" })));
    expect(bodies[0]?.prompt_cache_key).toBe("conversation-1");
    expect(bodies[0]?.session_id).toBeUndefined();
    expect(bodies[0]?.cache_control).toBeUndefined();
  });
});

describe("recap of a conversation", () => {
  it("keeps only what the person and the bot said, as text", () => {
    const entries = recap([
      user("what is in a.txt?"),
      bot("Let me look.", [{ type: "call", id: "c1", name: "read_file", input: { path: "a" } }]),
      toolResult("secret file body"),
      bot("It holds a shopping list."),
    ]);
    expect(entries.map((e) => e.role)).toEqual(["user", "assistant"]);
    expect(textOf(entries[0]?.content ?? [])).toContain("what is in a.txt?");
    expect(textOf(entries[1]?.content ?? [])).toBe("It holds a shopping list.");
    const all = JSON.stringify(entries);
    expect(all).not.toContain("secret file body");
    expect(all).not.toContain('"call"');
    expect(all).not.toContain("Let me look.");
  });

  it("keeps the last few turns and starts with the person", () => {
    const long: TranscriptEntry[] = [];
    for (let i = 1; i <= RECAP_TURNS + 3; i++) long.push(user(`question ${i}`), bot(`answer ${i}`));
    const entries = recap(long);
    expect(entries).toHaveLength(RECAP_TURNS * 2);
    expect(entries[0]?.role).toBe("user");
    expect(textOf(entries.at(-1)?.content ?? [])).toBe(`answer ${RECAP_TURNS + 3}`);
    expect(textOf(entries[0]?.content ?? [])).toContain(`question ${4}`);
  });

  it("stays within its character cap", () => {
    const huge = "x".repeat(RECAP_CHARS * 2);
    const entries = recap([user(huge), bot(huge), user("short"), bot(huge)]);
    const size = entries.reduce((n, e) => n + textOf(e.content).length, 0);
    expect(size).toBeLessThanOrEqual(RECAP_CHARS);
    expect(entries[0]?.role).toBe("user");
    expect(textOf(entries.at(-1)?.content ?? [])).toMatch(/x$/);
  });

  it("leaves out summaries, and says so only once when recapped again", () => {
    const first = recap([user(`${SUMMARY_PREFIX}old stuff`), user("hello"), bot("hi there")]);
    expect(JSON.stringify(first)).not.toContain("old stuff");
    const again = recap([...first, user("and now?"), bot("still here")]);
    const opening = textOf(again[0]?.content ?? []);
    const note = opening.split("\n")[0] as string;
    expect(note.length).toBeGreaterThan(0);
    expect(opening.indexOf(note, note.length)).toBe(-1);
    expect(textOf(again[0]?.content ?? [])).toContain("hello");
  });

  it("gives nothing for an empty conversation or one with no words yet", () => {
    expect(recap([])).toEqual([]);
    expect(recap([toolResult("x")])).toEqual([]);
  });
});
