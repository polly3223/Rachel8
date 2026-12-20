import {
  cancelRevivedClosings,
  el,
  forceReflow,
  sweepStaleLiveElements,
  triggerFlash,
  waitForExitAnimations,
} from "./dom.ts";

export type ExitClass = "live-exit" | "live-exit-done";

export interface LiveItemSpec<T> {
  key: string;
  hash: string;
  data: T;
}

export interface ReconcileResult {
  added: number;
  updated: number;
  removed: number;
  changed: boolean;
}

export interface ReconcileListOptions<T> {
  list: HTMLUListElement;
  items: LiveItemSpec<T>[];
  emptyText?: string;
  isLiveUpdate: boolean;
  createRow: (item: T) => HTMLLIElement;
  exitClass?: (key: string, row: HTMLLIElement) => ExitClass;
}

const listSeq = new WeakMap<HTMLUListElement, number>();

function createEmptyRow(text: string): HTMLLIElement {
  const li = document.createElement("li");
  li.dataset["empty"] = "1";
  li.appendChild(el("p", "empty-row", text));
  return li;
}

function renderEmptyListState(list: HTMLUListElement, emptyText: string | undefined): void {
  if (!emptyText) {
    list.replaceChildren();
    return;
  }
  const currentEmpty = list.querySelector<HTMLLIElement>(":scope > li[data-empty='1']");
  if (currentEmpty?.textContent !== emptyText || list.children.length !== 1) {
    list.replaceChildren(createEmptyRow(emptyText));
  }
}

async function exitRemovedRows<T>(
  list: HTMLUListElement,
  allRemoved: HTMLLIElement[],
  seq: number,
  options: Pick<ReconcileListOptions<T>, "isLiveUpdate" | "exitClass">,
): Promise<boolean> {
  const newlyExiting = allRemoved.filter((row) => row.dataset["closing"] !== "1");
  if (allRemoved.length > 0 && options.isLiveUpdate) {
    for (const row of newlyExiting) {
      row.dataset["closing"] = "1";
      const cls = options.exitClass
        ? options.exitClass(row.dataset["liveKey"] ?? "", row)
        : "live-exit";
      row.classList.remove("live-new", "live-flash");
      row.classList.add(cls);
    }
    if (newlyExiting.length > 0) forceReflow(list);
    await waitForExitAnimations(allRemoved);
    if (listSeq.get(list) !== seq) return false;
  }
  for (const row of allRemoved) row.remove();
  return true;
}

function indexLiveRows(list: HTMLUListElement): Map<string, HTMLLIElement> {
  const byKey = new Map<string, HTMLLIElement>();
  for (const child of [...list.children]) {
    if (
      child instanceof HTMLLIElement &&
      child.dataset["liveKey"] &&
      child.dataset["closing"] !== "1"
    ) {
      byKey.set(child.dataset["liveKey"], child);
    }
  }
  return byKey;
}

function updateExistingListRow<T>(
  list: HTMLUListElement,
  existing: HTMLLIElement,
  spec: LiveItemSpec<T>,
  anchorIndex: number,
  options: Pick<ReconcileListOptions<T>, "isLiveUpdate" | "createRow">,
): boolean {
  const targetAtPos = list.children[anchorIndex] ?? null;
  if (targetAtPos !== existing) list.insertBefore(existing, targetAtPos);
  if (existing.dataset["liveHash"] === spec.hash) return false;
  const fresh = options.createRow(spec.data);
  existing.className = fresh.className;
  existing.replaceChildren(...fresh.childNodes);
  existing.dataset["liveHash"] = spec.hash;
  if (options.isLiveUpdate) triggerFlash(existing);
  return true;
}

function syncOrderedListRows<T>(
  list: HTMLUListElement,
  items: LiveItemSpec<T>[],
  byKey: Map<string, HTMLLIElement>,
  options: Pick<ReconcileListOptions<T>, "isLiveUpdate" | "createRow">,
): { added: number; updated: number } {
  let added = 0;
  let updated = 0;
  for (const [anchorIndex, spec] of items.entries()) {
    const existing = byKey.get(spec.key);
    if (existing) {
      if (updateExistingListRow(list, existing, spec, anchorIndex, options)) updated += 1;
      continue;
    }
    const fresh = options.createRow(spec.data);
    fresh.dataset["liveKey"] = spec.key;
    fresh.dataset["liveHash"] = spec.hash;
    if (options.isLiveUpdate) fresh.classList.add("live-new");
    list.insertBefore(fresh, list.children[anchorIndex] ?? null);
    added += 1;
  }
  return { added, updated };
}

export async function reconcileKeyedList<T>(
  options: ReconcileListOptions<T>,
): Promise<ReconcileResult> {
  const { list, items, emptyText, isLiveUpdate, createRow, exitClass } = options;
  const seq = (listSeq.get(list) ?? 0) + 1;
  listSeq.set(list, seq);

  const nextKeys = new Set(items.map((item) => item.key));
  const existingRows = [...list.children].filter(
    (child): child is HTMLLIElement =>
      child instanceof HTMLLIElement && Boolean(child.dataset["liveKey"]),
  );

  cancelRevivedClosings(existingRows, nextKeys, "liveKey");

  // Track ALL rows absent from nextKeys, including already-closing rows from a superseded SSE
  // pass, so rapid back-to-back updates can never orphan invisible closing nodes.
  const allRemoved = existingRows.filter((row) => !nextKeys.has(row.dataset["liveKey"] ?? ""));
  const stillCurrent = await exitRemovedRows(list, allRemoved, seq, { isLiveUpdate, exitClass });
  if (!stillCurrent) return { added: 0, updated: 0, removed: 0, changed: false };

  if (items.length === 0) {
    renderEmptyListState(list, emptyText);
    return { added: 0, updated: 0, removed: allRemoved.length, changed: allRemoved.length > 0 };
  }

  for (const emptyEl of list.querySelectorAll(":scope > li[data-empty='1']")) {
    emptyEl.remove();
  }

  const byKey = indexLiveRows(list);
  const { added, updated } = syncOrderedListRows(list, items, byKey, { isLiveUpdate, createRow });
  sweepStaleLiveElements(list, nextKeys, "liveKey");

  return {
    added,
    updated,
    removed: allRemoved.length,
    changed: added + updated + allRemoved.length > 0,
  };
}
