import type { HubSnapshot } from "../types.ts";
import {
  bindDisclosure,
  byId,
  cancelRevivedClosings,
  el,
  forceReflow,
  renderRichInline,
  sweepStaleLiveElements,
  triggerFlash,
  waitForExitAnimations,
} from "./dom.ts";
import { type LiveItemSpec, reconcileKeyedList, type ReconcileResult } from "./reconcile.ts";

export interface TodosControllerOptions {
  tabButton: HTMLButtonElement;
  tabCount: HTMLSpanElement;
  isActive: () => boolean;
  onDisclosureToggle: () => void;
}

export interface TodosController {
  render(snapshot: HubSnapshot, isLiveUpdate: boolean): Promise<boolean>;
  hideLoader(): void;
}

function createTodoRow(item: string): HTMLLIElement {
  const li = el("li", "todo-item");

  const dot = el("span", "dot");
  dot.setAttribute("aria-hidden", "true");

  const body = el("div", "todo-text");
  const lines = item.split("\n");
  body.appendChild(renderRichInline(lines[0] ?? ""));

  const subLines = lines.slice(1).filter((line) => line.length > 0);
  if (subLines.length > 0) {
    const subList = el("ul", "todo-sublist");
    for (const sub of subLines) {
      const subLi = document.createElement("li");
      subLi.appendChild(renderRichInline(sub.startsWith("- ") ? sub.slice(2) : sub));
      subList.appendChild(subLi);
    }
    body.appendChild(subList);
  }

  li.append(dot, body);
  return li;
}

function createDoneRow(item: string): HTMLLIElement {
  const li = el("li", "done-row");
  const mark = el("span", "done-check", "✓");
  mark.setAttribute("aria-hidden", "true");
  const text = el("span", "done-text");
  text.appendChild(renderRichInline(item));
  li.append(mark, text);
  return li;
}

function createTodoSectionCard(title: string, count: number): HTMLElement {
  const group = el("section", "group-section");
  group.dataset["sectionKey"] = title;

  const head = el("div", "section-head");
  head.append(el("h2", undefined, title), el("span", "section-count", String(count)));

  const card = el("div", "card");
  card.appendChild(el("ul", "item-list"));

  group.append(head, card);
  return group;
}

function buildTodoItemSpecs(sectionTitle: string, items: string[]): LiveItemSpec<string>[] {
  const seenHeads = new Map<string, number>();
  return items.map((item) => {
    const head = item.split("\n")[0] ?? item;
    const dupIdx = seenHeads.get(head) ?? 0;
    seenHeads.set(head, dupIdx + 1);
    return {
      key: dupIdx === 0 ? `${sectionTitle}\0${head}` : `${sectionTitle}\0${head}\0${dupIdx}`,
      hash: item,
      data: item,
    };
  });
}

function indexVisibleSectionCards(container: HTMLDivElement): Map<string, HTMLElement> {
  const cardsByTitle = new Map<string, HTMLElement>();
  for (const child of [...container.children]) {
    if (
      child instanceof HTMLElement &&
      child.dataset["sectionKey"] &&
      child.dataset["closing"] !== "1"
    ) {
      cardsByTitle.set(child.dataset["sectionKey"], child);
    }
  }
  return cardsByTitle;
}

function syncTodoSectionCard(
  container: HTMLDivElement,
  section: HubSnapshot["todos"]["sections"][number],
  cardIdx: number,
  cardsByTitle: Map<string, HTMLElement>,
  isLiveUpdate: boolean,
): { card: HTMLElement; isNewCard: boolean; cardChanged: boolean } {
  const existing = cardsByTitle.get(section.title);
  if (existing) {
    const atPos = container.children[cardIdx] ?? null;
    if (atPos !== existing) container.insertBefore(existing, atPos);
    const countEl = existing.querySelector<HTMLSpanElement>(".section-count");
    const nextCountText = String(section.items.length);
    if (countEl && countEl.textContent !== nextCountText) {
      countEl.textContent = nextCountText;
      if (isLiveUpdate) triggerFlash(countEl);
    }
    return { card: existing, isNewCard: false, cardChanged: false };
  }
  const fresh = createTodoSectionCard(section.title, section.items.length);
  if (isLiveUpdate) fresh.classList.add("live-new");
  container.insertBefore(fresh, container.children[cardIdx] ?? null);
  return { card: fresh, isNewCard: true, cardChanged: isLiveUpdate };
}

export function createTodosController(options: TodosControllerOptions): TodosController {
  const todosLoading = byId<HTMLDivElement>("todos-loading");
  const todosSections = byId<HTMLDivElement>("todos-sections");
  const doneAccordion = byId<HTMLElement>("done-accordion");
  const doneToggle = byId<HTMLButtonElement>("done-toggle");
  const doneBody = byId<HTMLDivElement>("done-body");
  const doneSummary = byId<HTMLSpanElement>("done-summary");
  const doneList = byId<HTMLUListElement>("done-list");

  bindDisclosure(doneToggle, doneBody, options.onDisclosureToggle);

  let lastTodosJson = "";
  let todoRenderSeq = 0;
  const knownDoneKeys = new Set<string>();

  async function exitRemovedSectionCards(
    nextSectionTitles: Set<string>,
    seq: number,
    isLiveUpdate: boolean,
    movedToDone: boolean,
  ): Promise<{ stillCurrent: boolean; changed: boolean }> {
    const existingCards = [...todosSections.children].filter(
      (child): child is HTMLElement =>
        child instanceof HTMLElement && Boolean(child.dataset["sectionKey"]),
    );
    cancelRevivedClosings(existingCards, nextSectionTitles, "sectionKey");
    const allRemovedCards = existingCards.filter(
      (card) => !nextSectionTitles.has(card.dataset["sectionKey"] ?? ""),
    );
    const newlyExitingCards = allRemovedCards.filter((card) => card.dataset["closing"] !== "1");

    let changed = false;
    if (allRemovedCards.length > 0 && isLiveUpdate) {
      for (const card of newlyExitingCards) {
        card.dataset["closing"] = "1";
        card.classList.remove("live-new", "live-flash");
        card.classList.add(movedToDone ? "live-exit-done" : "live-exit");
      }
      if (newlyExitingCards.length > 0) forceReflow(todosSections);
      await waitForExitAnimations(allRemovedCards);
      if (seq !== todoRenderSeq) return { stillCurrent: false, changed: false };
      changed = true;
    }
    for (const card of allRemovedCards) card.remove();
    return { stillCurrent: true, changed };
  }

  async function reconcileVisibleTodoSections(
    visibleSections: HubSnapshot["todos"]["sections"],
    nextSectionTitles: Set<string>,
    seq: number,
    isLiveUpdate: boolean,
    movedToDone: boolean,
  ): Promise<{ stillCurrent: boolean; changed: boolean }> {
    if (visibleSections.length === 0) {
      const existingEmpty = todosSections.querySelector(":scope > .empty-box");
      if (!existingEmpty || todosSections.children.length !== 1) {
        todosSections.replaceChildren(el("div", "empty-box", "No open to-dos"));
      }
      return { stillCurrent: true, changed: false };
    }

    for (const emptyBox of todosSections.querySelectorAll(":scope > .empty-box")) {
      emptyBox.remove();
    }
    const cardsByTitle = indexVisibleSectionCards(todosSections);
    const listJobs: Promise<ReconcileResult>[] = [];
    let changed = false;

    for (const [cardIdx, section] of visibleSections.entries()) {
      const { card, isNewCard, cardChanged } = syncTodoSectionCard(
        todosSections,
        section,
        cardIdx,
        cardsByTitle,
        isLiveUpdate,
      );
      if (cardChanged) changed = true;
      const ul = card.querySelector<HTMLUListElement>("ul.item-list");
      if (!ul) continue;
      listJobs.push(
        reconcileKeyedList({
          list: ul,
          items: buildTodoItemSpecs(section.title, section.items),
          isLiveUpdate: isLiveUpdate && !isNewCard,
          createRow: createTodoRow,
          exitClass: () => (movedToDone ? "live-exit-done" : "live-exit"),
        }),
      );
    }

    const results = await Promise.all(listJobs);
    if (seq !== todoRenderSeq) return { stillCurrent: false, changed: false };
    if (results.some((res) => res.changed)) changed = true;
    sweepStaleLiveElements(todosSections, nextSectionTitles, "sectionKey");
    return { stillCurrent: true, changed };
  }

  async function renderRecentDone(
    recentDone: string[],
    seq: number,
    isLiveUpdate: boolean,
  ): Promise<{ stillCurrent: boolean; changed: boolean }> {
    if (recentDone.length === 0) {
      doneAccordion.hidden = true;
      doneList.replaceChildren();
      return { stillCurrent: true, changed: false };
    }
    doneAccordion.hidden = false;
    doneSummary.textContent = `Recently completed (${recentDone.length})`;
    const doneRes = await reconcileKeyedList({
      list: doneList,
      items: recentDone.map((item) => ({ key: item, hash: item, data: item })),
      isLiveUpdate,
      createRow: createDoneRow,
    });
    if (seq !== todoRenderSeq) return { stillCurrent: false, changed: false };
    if (isLiveUpdate && doneRes.added > 0) triggerFlash(doneToggle);
    return { stillCurrent: true, changed: doneRes.changed };
  }

  async function render(snapshot: HubSnapshot, isLiveUpdate: boolean): Promise<boolean> {
    const todosJson = JSON.stringify(snapshot.todos);
    if (todosJson === lastTodosJson) return false;
    lastTodosJson = todosJson;
    const seq = ++todoRenderSeq;

    const { todos } = snapshot;
    const movedToDone =
      isLiveUpdate &&
      todos.recentDone.some((doneItem) => !knownDoneKeys.has(doneItem) && doneItem.length > 0);
    const visibleSections = todos.sections.filter((section) => section.items.length > 0);
    const nextSectionTitles = new Set(visibleSections.map((section) => section.title));

    todosLoading.hidden = true;
    todosSections.hidden = false;

    const prevOpenCount = options.tabCount.textContent;
    options.tabCount.textContent = String(todos.openCount);
    options.tabCount.hidden = false;

    const exitState = await exitRemovedSectionCards(
      nextSectionTitles,
      seq,
      isLiveUpdate,
      movedToDone,
    );
    if (!exitState.stillCurrent) return false;

    const sectionState = await reconcileVisibleTodoSections(
      visibleSections,
      nextSectionTitles,
      seq,
      isLiveUpdate,
      movedToDone,
    );
    if (!sectionState.stillCurrent) return false;

    const doneState = await renderRecentDone(todos.recentDone, seq, isLiveUpdate);
    if (!doneState.stillCurrent) return false;

    knownDoneKeys.clear();
    for (const key of todos.recentDone) knownDoneKeys.add(key);

    const anyChange =
      exitState.changed ||
      sectionState.changed ||
      doneState.changed ||
      (isLiveUpdate && prevOpenCount !== String(todos.openCount));
    if (isLiveUpdate && anyChange && !options.isActive()) {
      triggerFlash(options.tabCount.hidden ? options.tabButton : options.tabCount);
    }

    return anyChange;
  }

  return {
    render,
    hideLoader: () => {
      todosLoading.hidden = true;
    },
  };
}
