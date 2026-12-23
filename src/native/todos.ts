import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { formatLocalDate } from "../lib/memory.ts";
import { ApiError } from "./errors.ts";
import { contentEtag, readTextIfExists, replaceFile } from "./files.ts";

export interface TodoSubItem {
  text: string;
  done: boolean;
}

export interface TodoItem {
  id: string;
  text: string;
  done: boolean;
  section: string;
  subItems: TodoSubItem[];
}

export interface TodoDocument {
  etag: string;
  lastUpdated: string;
  openCount: number;
  sections: { title: string; items: TodoItem[] }[];
  done: TodoItem[];
}

interface Block {
  item: TodoItem;
  start: number;
  end: number;
}

interface Section {
  title: string;
  done: boolean;
  heading: number;
  end: number;
}

interface Parsed {
  lines: string[];
  eol: string;
  sections: Section[];
  blocks: Block[];
  lastUpdatedLine: number;
}

const ITEM_RE = /^- \[( |x|X|→)\]\s+(.*)$/;
const SUB_ITEM_RE = /^\s+-\s+(?:\[( |x|X|→)\]\s+)?(.*)$/;
const INDENTED_RE = /^[ \t]+\S/;
const LAST_UPDATED_RE = /^(\s*Last updated:\s*)(.*)$/;
const HEADING_RE = /^##\s+(.*)$/;
const DONE_HEADING_RE = /^done/i;
const LINE_SPLIT_RE = /\r?\n/;
const WHITESPACE_RUN_RE = /\s+/g;
const DEFAULT_SECTION = "To-Do";
const MAX_LISTED_DONE = 100;

const cleanText = (value: string) => value.replace(WHITESPACE_RUN_RE, " ").trim();

function itemId(section: string, text: string, occurrence: number): string {
  return createHash("sha256")
    .update(`${section}\0${text}\0${occurrence}`)
    .digest("hex")
    .slice(0, 20);
}

function readSubItem(line: string): TodoSubItem | null {
  const match = SUB_ITEM_RE.exec(line);
  const text = match?.[2]?.trim();
  return text ? { text, done: match?.[1] !== undefined && match[1] !== " " } : null;
}

function findSections(lines: string[]): Section[] {
  const sections: Section[] = [];
  for (const [index, line] of lines.entries()) {
    const title = HEADING_RE.exec(line.trim())?.[1]?.trim();
    if (title === undefined) continue;
    const previous = sections.at(-1);
    if (previous) previous.end = index;
    sections.push({
      title,
      done: DONE_HEADING_RE.test(title),
      heading: index,
      end: lines.length,
    });
  }
  return sections;
}

function findBlocks(lines: string[], section: Section, seen: Map<string, number>): Block[] {
  const blocks: Block[] = [];
  for (let index = section.heading + 1; index < section.end; index++) {
    const match = ITEM_RE.exec(lines[index] ?? "");
    const text = match?.[2]?.trim();
    if (!text) continue;
    let end = index + 1;
    while (end < section.end && INDENTED_RE.test(lines[end] ?? "")) end++;
    const key = `${section.title}\0${text}`;
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    const item: TodoItem = {
      id: itemId(section.title, text, occurrence),
      text,
      done: match?.[1] !== " ",
      section: section.title,
      subItems: lines
        .slice(index + 1, end)
        .map(readSubItem)
        .filter((sub) => sub !== null),
    };
    blocks.push({ item, start: index, end });
    index = end - 1;
  }
  return blocks;
}

function parse(markdown: string): Parsed {
  const lines = markdown.split(LINE_SPLIT_RE);
  const sections = findSections(lines);
  const seen = new Map<string, number>();
  return {
    lines,
    eol: markdown.includes("\r\n") ? "\r\n" : "\n",
    sections,
    blocks: sections.flatMap((section) => findBlocks(lines, section, seen)),
    lastUpdatedLine: lines.findIndex((line) => LAST_UPDATED_RE.test(line)),
  };
}

function toDocument(markdown: string): TodoDocument {
  const parsed = parse(markdown);
  const open = parsed.sections
    .filter((section) => !section.done)
    .map((section) => ({
      title: section.title,
      items: parsed.blocks
        .filter(({ item, start }) => !item.done && start > section.heading && start < section.end)
        .map(({ item }) => item),
    }));
  const doneHeadings = new Set(
    parsed.sections.filter((section) => section.done).map((section) => section.title),
  );
  const updatedLine = parsed.lines[parsed.lastUpdatedLine] ?? "";
  return {
    etag: contentEtag(markdown),
    lastUpdated: LAST_UPDATED_RE.exec(updatedLine)?.[2]?.trim() ?? "",
    openCount: open.reduce((sum, section) => sum + section.items.length, 0),
    sections: open,
    done: parsed.blocks
      .filter(({ item }) => item.done && doneHeadings.has(item.section))
      .slice(0, MAX_LISTED_DONE)
      .map(({ item }) => item),
  };
}

function sectionInsertIndex(parsed: Parsed, section: Section): number {
  if (section.done) {
    // Newest completions first, below the heading and its optional blank line.
    const next = section.heading + 1;
    return parsed.lines[next]?.trim() === "" && next + 1 < section.end ? next + 1 : next;
  }
  const last = parsed.blocks.findLast(
    ({ start }) => start > section.heading && start < section.end,
  );
  if (last) return last.end;
  const next = section.heading + 1;
  return parsed.lines[next]?.trim() === "" && next < section.end ? next + 1 : next;
}

function insertIntoSection(
  markdown: string,
  title: string | null,
  wantsDone: boolean,
  block: string[],
): string {
  const parsed = parse(markdown);
  const candidates = parsed.sections.filter((section) => section.done === wantsDone);
  const section = title
    ? candidates.find((candidate) => candidate.title.toLowerCase() === title.toLowerCase())
    : candidates[0];
  const lines = [...parsed.lines];
  if (section) {
    lines.splice(sectionInsertIndex(parsed, section), 0, ...block);
    return lines.join(parsed.eol);
  }
  const heading = [`## ${title ?? (wantsDone ? "Done" : DEFAULT_SECTION)}`, "", ...block];
  const doneSection = wantsDone ? undefined : parsed.sections.find((candidate) => candidate.done);
  if (doneSection) {
    lines.splice(doneSection.heading, 0, ...heading, "");
    return lines.join(parsed.eol);
  }
  while (lines.length && lines.at(-1)?.trim() === "") lines.pop();
  return [...lines, ...(lines.length ? [""] : []), ...heading, ""].join(parsed.eol);
}

function removeBlock(markdown: string, block: Block): string {
  const parsed = parse(markdown);
  parsed.lines.splice(block.start, block.end - block.start);
  return parsed.lines.join(parsed.eol);
}

function stampLastUpdated(markdown: string): string {
  const parsed = parse(markdown);
  const line = parsed.lines[parsed.lastUpdatedLine];
  if (line === undefined) return markdown;
  parsed.lines[parsed.lastUpdatedLine] = line.replace(
    LAST_UPDATED_RE,
    (_match, prefix: string) => `${prefix}${formatLocalDate(new Date())}`,
  );
  return parsed.lines.join(parsed.eol);
}

export interface TodoPatch {
  text?: string;
  done?: boolean;
  section?: string;
}

/**
 * Structured edits on the human-owned Markdown file. Everything outside the touched item keeps its
 * exact text. Item ids follow content, and links remember earlier ids so queued offline edits land.
 */
export class TodoStore {
  private readonly path: string;
  private readonly db: Database;

  constructor(path: string, db: Database) {
    this.path = path;
    this.db = db;
  }

  read(): TodoDocument {
    return toDocument(readTextIfExists(this.path) ?? "");
  }

  private write(markdown: string): void {
    mkdirSync(dirname(this.path), { recursive: true });
    replaceFile(this.path, stampLastUpdated(markdown));
  }

  private link(oldId: string, newId: string, section: string): void {
    if (oldId === newId) return;
    this.db.run("DELETE FROM native_todo_links WHERE old_id=?", [newId]);
    this.db.run(
      "INSERT OR REPLACE INTO native_todo_links(old_id,new_id,section,created_at) VALUES(?,?,?,?)",
      [oldId, newId, section, Date.now()],
    );
  }

  private find(markdown: string, id: string): Block | null {
    const { blocks } = parse(markdown);
    const visited = new Set<string>();
    let current: string | undefined = id;
    while (current && !visited.has(current)) {
      const wanted: string = current;
      visited.add(wanted);
      const block = blocks.find(({ item }) => item.id === wanted);
      if (block) return block;
      const next = this.db
        .query("SELECT new_id FROM native_todo_links WHERE old_id=?")
        .get(wanted) as { new_id: string } | null;
      current = next?.new_id;
    }
    return null;
  }

  private originalSection(id: string): string | null {
    const row = this.db
      .query(
        "SELECT section FROM native_todo_links WHERE new_id=? ORDER BY created_at DESC LIMIT 1",
      )
      .get(id) as { section: string } | null;
    return row?.section ?? null;
  }

  /** Identical items can share text, so locate the inserted one by its position. */
  private inserted(before: string, after: string, text: string): TodoItem {
    const known = new Map<string, number>();
    for (const { item } of parse(before).blocks) known.set(item.id, 1);
    const blocks = parse(after).blocks.filter(({ item }) => item.text === text);
    const fresh = blocks.find(({ item }) => !known.has(item.id)) ?? blocks[0];
    if (!fresh) throw new Error("Saved to-do item could not be located");
    return fresh.item;
  }

  add(input: { text: string; section?: string }): TodoItem {
    const text = cleanText(input.text);
    if (!text) throw new ApiError("bad_request", "To-do text cannot be empty.");
    const markdown = readTextIfExists(this.path) ?? "# To-Do\n";
    const section = input.section ? cleanText(input.section) : null;
    if (section && DONE_HEADING_RE.test(section)) {
      throw new ApiError("bad_request", "Choose an open section.");
    }
    const next = insertIntoSection(markdown, section, false, [`- [ ] ${text}`]);
    this.write(next);
    return this.inserted(markdown, next, text);
  }

  private targetSection(block: Block, patch: TodoPatch, done: boolean): string | null {
    if (done) return null;
    if (patch.section) return cleanText(patch.section);
    return block.item.done ? this.originalSection(block.item.id) : block.item.section;
  }

  /** Work out the item's new line and whether it has to move to another section. */
  private plan(markdown: string, block: Block, patch: TodoPatch) {
    const { item, start } = block;
    const text = patch.text === undefined ? item.text : cleanText(patch.text);
    if (!text) throw new ApiError("bad_request", "To-do text cannot be empty.");
    const done = patch.done ?? item.done;
    const section = this.targetSection(block, patch, done);
    // An unchanged state keeps its exact marker, including the "moved" arrow.
    const original = ITEM_RE.exec(parse(markdown).lines[start] ?? "")?.[1] ?? " ";
    const marker = done === item.done ? original : done ? "x" : " ";
    const moves =
      done !== item.done ||
      (section !== null && section.toLowerCase() !== item.section.toLowerCase());
    return { text, done, section, moves, line: `- [${marker}] ${text}` };
  }

  update(id: string, patch: TodoPatch): TodoItem {
    const markdown = readTextIfExists(this.path) ?? "";
    const block = this.find(markdown, id);
    if (!block) throw new ApiError("not_found", "That to-do item no longer exists.");
    const { text, done, section, moves, line } = this.plan(markdown, block, patch);
    const { lines, eol } = parse(markdown);
    const body = [line, ...lines.slice(block.start + 1, block.end)];
    let saved: TodoItem | undefined;
    let next: string;
    if (moves) {
      const without = removeBlock(markdown, block);
      next = insertIntoSection(without, section, done, body);
      saved = this.inserted(without, next, text);
    } else {
      lines[block.start] = line;
      next = lines.join(eol);
      saved = parse(next).blocks.find(({ start }) => start === block.start)?.item;
    }
    if (next === markdown || !saved) return block.item;
    this.write(next);
    this.link(block.item.id, saved.id, block.item.section);
    return saved;
  }

  remove(id: string): void {
    const markdown = readTextIfExists(this.path) ?? "";
    const block = this.find(markdown, id);
    if (!block) throw new ApiError("not_found", "That to-do item no longer exists.");
    this.write(removeBlock(markdown, block));
  }
}
