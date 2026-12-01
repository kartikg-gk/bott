import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_NOTES, NoteError, NoteShelf, pointAt, pointers } from "../../src/bots/notes.ts";

describe("note index lines", () => {
  it("adds a Notes section with one line per note", () => {
    const once = pointAt("# Knowledge\nTides turn twice a day.\n", "ports", "Harbour hours");
    expect(once).toBe(
      "# Knowledge\nTides turn twice a day.\n\n## Notes\n- notes/ports.md: Harbour hours\n",
    );
    const twice = pointAt(once, "boats", "Which boats we use");
    expect(twice).toBe(
      "# Knowledge\nTides turn twice a day.\n\n## Notes\n- notes/ports.md: Harbour hours\n" +
        "- notes/boats.md: Which boats we use\n",
    );
    expect([...pointers(twice)]).toEqual([
      ["ports", "Harbour hours"],
      ["boats", "Which boats we use"],
    ]);
  });

  it("replaces a note's line in place and removes it on request", () => {
    const text = "## Notes\n- notes/ports.md: Old\n- notes/boats.md: Boats\n\nMore facts.\n";
    expect(pointAt(text, "ports", "New")).toBe(
      "## Notes\n- notes/ports.md: New\n- notes/boats.md: Boats\n\nMore facts.\n",
    );
    expect(pointAt(text, "ports", null)).toBe("## Notes\n- notes/boats.md: Boats\n\nMore facts.\n");
    expect(pointAt(text, "absent", null)).toBe(text);
  });

  it("adds under an existing Notes section, after its last line", () => {
    const text = "Intro\n## Notes\n- notes/a.md: A\n\n## Later\nx\n";
    expect(pointAt(text, "b", "B")).toBe(
      "Intro\n## Notes\n- notes/a.md: A\n- notes/b.md: B\n\n## Later\nx\n",
    );
  });

  it("keeps a summary to one short line", () => {
    const line = pointAt("", "a", `  two\nlines ${"x".repeat(200)}`);
    const summary = pointers(line).get("a") as string;
    expect(summary.startsWith("two lines x")).toBe(true);
    expect(summary.length).toBe(100);
  });
});

describe("note shelf", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const shelf = () => {
    const dir = mkdtempSync(join(tmpdir(), "notes-"));
    dirs.push(dir);
    return { dir, shelf: new NoteShelf(dir) };
  };

  it("writes a note with its line in KNOWLEDGE.md, lists, reads and removes it", () => {
    const { dir, shelf: notes } = shelf();
    expect(notes.list()).toEqual([]);
    notes.write("ports", "Panaji opens at six.", "Harbour hours");
    expect(readFileSync(join(dir, "notes", "ports.md"), "utf8")).toBe("Panaji opens at six.");
    expect(readFileSync(join(dir, "KNOWLEDGE.md"), "utf8")).toContain(
      "- notes/ports.md: Harbour hours",
    );
    expect(notes.list()).toEqual([{ name: "ports", summary: "Harbour hours", bytes: 20 }]);
    expect(notes.read("ports")).toBe("Panaji opens at six.");
    expect(notes.read("missing")).toBeNull();
    expect(notes.remove("ports")).not.toBeNull();
    expect(notes.remove("ports")).toBeNull();
    expect(existsSync(join(dir, "notes", "ports.md"))).toBe(false);
    expect(readFileSync(join(dir, "KNOWLEDGE.md"), "utf8")).not.toContain("ports");
  });

  it("refuses bad names, empty summaries, big notes and too many notes", () => {
    const { shelf: notes } = shelf();
    expect(() => notes.write("../x", "t", "s")).toThrow(NoteError);
    expect(() => notes.write("Caps", "t", "s")).toThrow(NoteError);
    expect(() => notes.write("ok", "t", "  ")).toThrow(NoteError);
    expect(() => notes.write("ok", "x".repeat(64_001), "s")).toThrow(NoteError);
    expect(() => notes.write("ok", "a\0b", "s")).toThrow(NoteError);
    expect(() => notes.read("../KNOWLEDGE")).toThrow(NoteError);
    for (let i = 0; i < MAX_NOTES; i++) notes.write(`n${i}`, "t", "s");
    expect(() => notes.write("one-more", "t", "s")).toThrow(NoteError);
    // Rewriting a note that exists is still fine at the limit.
    notes.write("n0", "changed", "s");
    expect(notes.read("n0")).toBe("changed");
  });

  it("lists a note whose line was lost with an empty summary", () => {
    const { dir, shelf: notes } = shelf();
    notes.write("ports", "x", "Hours");
    rmSync(join(dir, "KNOWLEDGE.md"));
    expect(notes.list()).toEqual([{ name: "ports", summary: "", bytes: 1 }]);
  });
});
