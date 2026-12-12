import { Column, Row, Scroll, type Style, type VNode } from "@tarve/core";
import { app, onAppEvent } from "../core/plugin";
import { refresh } from "../state/store";

/** A row of a file list and the gap under it. */
export const ROW_STEP = 37;
/** Rows built past each edge of the view: scrolling over half of them builds none again. */
const OVERSCAN = 10;
/** The height a list is taken to show until it is measured. */
const UNMEASURED = 800;
/** Where a focused row out of view is built: far outside the list, so it keeps the focus unseen. */
const PARKED: Style = { position: "absolute", top: -1e6, left: 0 };

interface ListScroll {
  /** The folder listed: another one opens at the top. */
  folder: string;
  /** Where the list is scrolled to. */
  offset: number;
  /** Where it was scrolled to when its rows were built. */
  built: number;
  /** The height it shows; 0 until measured. */
  height: number;
}

const lists = new Map<string, ListScroll>();
let focused: string | null = null;

// Scrolling is read from the app's events, not onScroll: Tarve renders the whole app after each
// event a handler takes, every frame of a fling. The rows are built again once the view nears
// the edge of those built.
onAppEvent(event => {
  if (event.type === "focus") focused = event.id;
  else if (event.type === "blur" && event.id === focused) focused = null;
  else if (event.type === "scroll") {
    const list = lists.get(event.id);
    if (!list) return;
    list.offset = event.offset;
    if (Math.abs(event.offset - list.built) > (OVERSCAN / 2) * ROW_STEP) refresh();
  }
});

/** The index of the row holding the keyboard focus, when it is a row of this list. */
function focusedRow(rowIds: string, count: number): number | undefined {
  if (!focused?.startsWith(rowIds)) return undefined;
  const index = Number.parseInt(focused.slice(rowIds.length), 10);
  return index < count ? index : undefined;
}

/** Scrolls list `id` just enough for row `index` to be in view. */
export function revealRow(id: string, index: number): void {
  const list = lists.get(id);
  if (!list) return;
  const top = index * ROW_STEP;
  const offset = top < list.offset ? top : top + ROW_STEP > list.offset + list.height ? top + ROW_STEP - list.height : list.offset;
  if (offset === list.offset) return;
  list.offset = offset;
  refresh();
  app().scrollTo(id, { y: offset });
}

/**
 * A file list: only the rows near the view are built, however long the folder. The row with the
 * keyboard focus stays built out of view, so the list's keys keep working while it is scrolled away.
 */
export function FileRows<T>(props: {
  id: string;
  folder: string;
  items: readonly T[];
  keyOf: (item: T) => string;
  /** What the ids of a row's nodes start with, before its index. */
  rowIds: string;
  row: (item: T, index: number) => VNode;
  /** Shown instead of an empty list. */
  empty?: VNode | null;
  style?: Style;
}): VNode | null {
  const { id, items } = props;
  let list = lists.get(id);
  if (!list) lists.set(id, list = { folder: props.folder, offset: 0, built: 0, height: 0 });
  if (list.folder !== props.folder) {
    list.folder = props.folder;
    if (list.offset > 0) app().scrollTo(id, { y: 0 });
    list.offset = 0;
  }
  // Shorter content moves the scroll to its end without a scroll event.
  list.offset = Math.min(list.offset, Math.max(0, items.length * ROW_STEP - list.height));
  list.built = list.offset;
  if (!items.length) return props.empty ?? null;
  const height = list.height || UNMEASURED;
  const start = Math.max(0, Math.floor(list.offset / ROW_STEP) - OVERSCAN);
  const end = Math.min(items.length, Math.ceil((list.offset + height) / ROW_STEP) + OVERSCAN);
  const kept = focusedRow(props.rowIds, items.length);
  const build = (index: number, style?: Style) => (
    <Row key={props.keyOf(items[index]!)} style={{ width: "100%", height: ROW_STEP, shrink: 0, ...style }}>
      <Column flex={1} style={{ height: ROW_STEP, padding: { left: 4, right: 4 } }}>{props.row(items[index]!, index)}</Column>
    </Row>
  );
  const rows: VNode[] = [];
  for (let index = start; index < end; index++) rows.push(build(index));
  const settle = (size: { height: number }) => {
    if (size.height > 0) list.height = size.height;
    // Drawn again, its tab or pane back on screen, the list opens at its top: back to where it was.
    if (list.offset > 0) app().scrollTo(id, { y: list.offset });
  };
  return (
    <Scroll id={id} flex={1} onSize={settle} style={{ minHeight: 0, ...props.style }}>
      <Column style={{ width: "100%" }}>
        {/* Keyed with a slash, which no file name holds. */}
        {start > 0 ? <Row key="/before" style={{ height: start * ROW_STEP, shrink: 0 }} /> : null}
        {rows}
        {end < items.length ? <Row key="/after" style={{ height: (items.length - end) * ROW_STEP, shrink: 0 }} /> : null}
        {kept !== undefined && (kept < start || kept >= end) ? build(kept, PARKED) : null}
      </Column>
    </Scroll>
  );
}
