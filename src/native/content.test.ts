import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { symlink } from "node:fs/promises";
import { join } from "node:path";

import { formatLocalDate } from "../lib/memory.ts";
import type { CanvasVersion } from "./canvas.ts";
import type { MemoryDocument, MemoryHit, MemoryItem } from "./memory-docs.ts";
import { createHarness, type Harness, type NativeClient } from "./test-harness.ts";
import type { TodoDocument, TodoItem } from "./todos.ts";

let h: Harness;
let api: NativeClient;
beforeEach(async () => {
  h = await createHarness();
  api = await h.serve();
  await api.pair();
});
afterEach(() => h.close());

const TODOS = "rachel-memory/context/todos.md";
const MARKDOWN = `# To-Do
Last updated: 2020-01-01

Intro prose that must survive.

## Work
- [ ] Send the proposal
  - [ ] Attach pricing
  - [x] Draft intro
- [ ] Book travel

## Home

- [ ] Call the plumber

## Done

- [x] Older task
- [→] Moved task
`;

describe("interactive to-dos", () => {
  type Saved = { item: TodoItem | null; todos: TodoDocument };
  const file = () => Bun.file(join(h.dir, TODOS)).text();
  const load = async () => (await api.get<{ todos: TodoDocument }>("/v1/todos")).body.todos;
  const patch = (id: string | undefined, body: object) =>
    api.call<Saved>("PATCH", `/v1/todos/items/${id}`, body);
  const stamped = (markdown: string) => markdown.replace("2020-01-01", formatLocalDate(new Date()));
  beforeEach(() => h.write(TODOS, MARKDOWN));

  test("reads sections, nested items and completed work", async () => {
    const todos = await load();
    expect(todos).toMatchObject({ lastUpdated: "2020-01-01", openCount: 3 });
    expect(todos.sections.map((section) => section.title)).toEqual(["Work", "Home"]);
    expect(todos.sections[0]?.items[0]).toMatchObject({
      text: "Send the proposal",
      subItems: [
        { text: "Attach pricing", done: false },
        { text: "Draft intro", done: true },
      ],
    });
    expect(todos.done.map((item) => item.text)).toEqual(["Older task", "Moved task"]);
  });

  test("completing and reopening moves the whole item and restores the file", async () => {
    const item = (await load()).sections[0]?.items[0];
    const done = await patch(item?.id, { done: true });
    expect(done.body.todos.openCount).toBe(2);
    expect(await file()).toBe(
      stamped(MARKDOWN)
        .replace("- [ ] Send the proposal\n  - [ ] Attach pricing\n  - [x] Draft intro\n", "")
        .replace(
          "- [x] Older task",
          "- [x] Send the proposal\n  - [ ] Attach pricing\n  - [x] Draft intro\n- [x] Older task",
        ),
    );
    const reopened = await patch(done.body.item?.id, { done: false });
    expect(reopened.body.item?.section).toBe("Work");
    expect(await file()).toBe(
      stamped(MARKDOWN).replace(
        "- [ ] Send the proposal\n  - [ ] Attach pricing\n  - [x] Draft intro\n- [ ] Book travel\n",
        "- [ ] Book travel\n- [ ] Send the proposal\n  - [ ] Attach pricing\n  - [x] Draft intro\n",
      ),
    );
  });

  test("edits queued offline against an old id still land on the renamed item", async () => {
    const original = (await load()).sections[0]?.items[1];
    await patch(original?.id, { text: "Book train\ntickets" });
    const second = await patch(original?.id, { done: true });
    expect(second.status).toBe(200);
    expect(second.body.todos.done[0]?.text).toBe("Book train tickets");
    // Repeating the same queued operation changes nothing.
    const before = await file();
    expect((await patch(original?.id, { done: true })).status).toBe(200);
    expect(await file()).toBe(before);
  });

  test("adding is idempotent, creates sections above Done, and deleting is exact", async () => {
    const body = { text: "Buy milk", section: "Home", requestId: "request-1" };
    const added = await api.post<Saved>("/v1/todos/items", body);
    expect(added.status).toBe(201);
    expect((await api.post<Saved>("/v1/todos/items", body)).body.item?.id).toBe(
      added.body.item?.id ?? "",
    );
    expect(await file()).toBe(
      stamped(MARKDOWN).replace(
        "- [ ] Call the plumber\n",
        "- [ ] Call the plumber\n- [ ] Buy milk\n",
      ),
    );
    await api.call("DELETE", `/v1/todos/items/${added.body.item?.id}`);
    expect(await file()).toBe(stamped(MARKDOWN));
    expect((await api.call("DELETE", `/v1/todos/items/${added.body.item?.id}`)).status).toBe(404);
    await api.post("/v1/todos/items", { text: "Read", section: "Someday" });
    expect(await file()).toContain("## Someday\n\n- [ ] Read\n\n## Done");
  });

  test("starts a new file and keeps Windows line endings", async () => {
    await h.write(TODOS, "## Work\r\n- [ ] One\r\n");
    await api.post("/v1/todos/items", { text: "Two" });
    expect(await file()).toBe("## Work\r\n- [ ] One\r\n- [ ] Two\r\n");
    await Bun.file(join(h.dir, TODOS)).delete();
    expect((await load()).openCount).toBe(0);
    const added = await api.post<Saved>("/v1/todos/items", { text: "First" });
    expect(added.body.todos.sections[0]?.items[0]?.text).toBe("First");
  });
});

describe("canvas versions", () => {
  type Listing = {
    canvas: { title: string } | null;
    html: string | null;
    versions: CanvasVersion[];
    preservedAs?: string | null;
  };
  const save = (name: string, html: string, meta?: object) =>
    Promise.all([
      h.write(`rachel-memory/canvas/saved/${name}.html`, html),
      meta ? h.write(`rachel-memory/canvas/saved/${name}.json`, JSON.stringify(meta)) : null,
    ]);

  test("lists slugs and v1..vN snapshots, reads one, and activates it", async () => {
    await save("roadmap-v1", "<h1>Roadmap one</h1>");
    await save("roadmap-v2", "<h1>Two</h1>", { title: "Roadmap", subtitle: "Second pass" });
    await save("budget/v3", "<title>Budget</title>");
    await save("standalone", "<h1>Standalone</h1>");
    const { body } = await api.get<Listing>("/v1/canvas/versions");
    expect(
      body.versions
        .map(({ slug, group, version, title }) => ({ slug, group, version, title }))
        .sort((a, b) => a.slug.localeCompare(b.slug)),
    ).toEqual([
      { slug: "budget@v3", group: "budget", version: 3, title: "Budget" },
      { slug: "roadmap-v1", group: "roadmap", version: 1, title: "Roadmap one" },
      { slug: "roadmap-v2", group: "roadmap", version: 2, title: "Roadmap" },
      { slug: "standalone", group: "standalone", version: null, title: "Standalone" },
    ]);
    const nested = await api.get<{ html: string }>("/v1/canvas/versions/budget@v3");
    expect(nested.body.html).toBe("<title>Budget</title>");

    const live = api.live();
    await live.waitFor((event) => event.type === "hub.updated");
    const activated = await api.post<Listing>("/v1/canvas/activate", { slug: "roadmap-v2" });
    expect(activated.body).toMatchObject({
      canvas: { title: "Roadmap", subtitle: "Second pass" },
      html: "<h1>Two</h1>",
      preservedAs: null,
    });
    expect(activated.body.versions.find((version) => version.active)?.slug).toBe("roadmap-v2");
    const event = await live.waitFor((item) => item.type === "canvas.updated");
    expect(event.data["canvas"]).toMatchObject({ title: "Roadmap" });
  });

  test("activating never discards a current canvas that was not saved", async () => {
    await save("plan-v1", "<h1>Plan</h1>");
    await h.write("rachel-memory/canvas/current.html", "<h1>Plan</h1><p>unsaved edits</p>");
    const { body } = await api.post<Listing>("/v1/canvas/activate", { slug: "plan-v1" });
    expect(body.preservedAs).toBe("plan-v2");
    const kept = await api.get<{ html: string }>("/v1/canvas/versions/plan-v2");
    expect(kept.body.html).toContain("unsaved edits");
  });

  test("rejects traversal and unknown names", async () => {
    for (const slug of ["..%2F..%2FMEMORY", "..", ".hidden", "a%2Fb", "x@v1%2F.."]) {
      expect((await api.get(`/v1/canvas/versions/${slug}`)).status).toBeOneOf([400, 404]);
    }
    expect((await api.post("/v1/canvas/activate", { slug: "../current" })).status).toBe(400);
    expect((await api.get("/v1/canvas/versions/missing")).status).toBe(404);
  });
});

describe("memory", () => {
  beforeEach(async () => {
    await h.write("rachel-memory/MEMORY.md", "# Core\nPrefers concise zebra answers.");
    await h.write("rachel-memory/context/project-alpha.md", "Alpha ships the zebra dashboard.");
    await h.write("rachel-memory/context/_archive/old.md", "Archived zebra notes.");
    await h.write("rachel-memory/daily-logs/2026-01-02.md", "Discussed zebra migration.");
    await h.write(
      "rachel-memory/canvas/saved/zoo.html",
      "<title>Zoo</title><script>var hidden='giraffe'</script><p>A zebra chart</p>",
    );
    await h.write("customers/acme/OVERVIEW.md", "Acme uses zebra scanners.");
  });
  const read = (path: string) =>
    api.get<MemoryDocument>(`/v1/memory/document?path=${encodeURIComponent(path)}`);

  test("search covers curated memory, customers, daily logs and canvases", async () => {
    const { body } = await api.get<{ results: MemoryHit[] }>("/v1/memory/search?q=zebra&limit=20");
    expect(new Set(body.results.map((hit) => hit.source))).toEqual(
      new Set(["core", "context", "archive", "customer", "daily", "canvas"]),
    );
    for (const hit of body.results) {
      if (hit.path) expect((await read(hit.path)).status).toBe(200);
      else expect(hit).toMatchObject({ source: "customer", title: "customer:acme" });
    }
    const script = await api.get<{ results: MemoryHit[] }>("/v1/memory/search?q=giraffe");
    expect(script.body.results).toEqual([]);
    expect(
      (await api.get<{ results: MemoryHit[] }>("/v1/memory/search?q=%22")).body.results,
    ).toEqual([]);
  });

  test("search excerpts and documents mask credentials, and masked files cannot be saved", async () => {
    const secret = `sk-proj-${"b".repeat(32)}`;
    await h.write("rachel-memory/context/keys.md", `zebra password: hunter2 ${secret}`);
    const search = await api.get<{ results: MemoryHit[] }>("/v1/memory/search?q=password");
    expect(JSON.stringify(search.body)).not.toContain("hunter2");
    const { body } = await read("context/keys.md");
    expect(body.content).not.toContain(secret);
    expect(body.writable).toBe(false);
    const saved = await api.call("PUT", "/v1/memory/document", {
      path: "context/keys.md",
      content: body.content,
      expectedEtag: body.etag,
    });
    expect(saved.status).toBe(403);
    expect(await Bun.file(join(h.dir, "rachel-memory/context/keys.md")).text()).toContain(secret);
  });

  test("edits need the current ETag, conflict when stale, and refresh the index", async () => {
    const { body } = await read("context/project-alpha.md");
    const put = (payload: object, headers?: Record<string, string>) =>
      api.call<MemoryDocument & { currentEtag?: string }>(
        "PUT",
        "/v1/memory/document",
        payload,
        headers,
      );
    const path = "context/project-alpha.md";
    expect((await put({ path, content: "x" })).status).toBe(428);
    const saved = await put({ path, content: "Alpha now tracks okapi.", expectedEtag: body.etag });
    expect(saved.status).toBe(200);
    const stale = await put({ path, content: "Lost update" }, { "If-Match": `"${body.etag}"` });
    expect(stale).toMatchObject({ status: 409, body: { currentEtag: saved.body.etag } });
    expect((await read(path)).body.content).toBe("Alpha now tracks okapi.");
    const search = await api.get<{ results: MemoryHit[] }>("/v1/memory/search?q=okapi");
    expect(search.body.results[0]?.path).toBe(path);
    const again = await put({ path, content: "Third" }, { "If-Match": `"${saved.body.etag}"` });
    expect(again.status).toBe(200);
  });

  test("archives, logs and canvases are read-only", async () => {
    const { body } = await api.get<{ items: MemoryItem[] }>("/v1/memory/items");
    const readOnly = body.items.filter((item) => !item.writable).map((item) => item.path);
    expect(readOnly.sort()).toEqual([
      "canvas/saved/zoo.html",
      "context/_archive/old.md",
      "daily-logs/2026-01-02.md",
    ]);
    for (const path of readOnly) {
      const document = await read(path);
      const saved = await api.call("PUT", "/v1/memory/document", {
        path,
        content: "changed",
        expectedEtag: document.body.etag,
      });
      expect(saved.status).toBe(403);
    }
  });

  test("documents outside rachel-memory are unreachable", async () => {
    await h.write("vault/secret.md", "top secret");
    await symlink(join(h.dir, "vault/secret.md"), join(h.dir, "rachel-memory/context/innocent.md"));
    for (const path of [
      "../vault/secret.md",
      "context/../../vault/secret.md",
      "context/innocent.md",
      "/etc/passwd",
      "rachel.db",
      "customers/acme/OVERVIEW.md",
      "context/.hidden.md",
      "context\\..\\..\\vault\\secret.md",
      "",
    ]) {
      expect((await read(path)).status).toBe(400);
    }
    expect((await read("context/missing.md")).status).toBe(404);
  });
});
