import { Column, Pressable, Row, Text } from "@tarve/core";
import { t } from "../i18n";
import { refresh } from "../state/store";
import { Glyph } from "../ui/icons";
import { mono } from "../ui/kit";
import { color, radius, shadow } from "../ui/tokens";

/** The pick after an arrow key over `count` folders, wrapping at both ends; undefined for any other key. */
export function nextPick(key: string, pick: number | undefined, count: number): number | undefined {
  if (!count || (key !== "ArrowDown" && key !== "ArrowUp")) return undefined;
  const step = key === "ArrowDown" ? 1 : -1;
  return pick === undefined || pick >= count ? (step > 0 ? 0 : count - 1) : (pick + step + count) % count;
}

/** Whether a press named the path field `field` or the history `list` under it. */
export function pressedInside(id: string | null, field: string, list: string): boolean {
  return id === field || id === list || (id?.startsWith(`${list}-`) ?? false);
}

/**
 * The most opened folders under a path field, narrowed by what was typed. Its contents take no
 * pointer (pointerEvents "none"), so a press always names one of its ids and pressedInside can
 * tell it from a press elsewhere. Its parent must be positioned around the field.
 */
export function HistoryList(props: { id: string; folders: string[]; pick?: number; onGo: (path: string) => void; onForget: (path: string) => void }) {
  if (!props.folders.length) return null;
  return (
    <Column
      id={props.id}
      portal
      gap={1}
      style={{ position: "absolute", top: 36, left: 0, width: "100%", zIndex: 1000, padding: 6, radius: radius.panel, background: color.panel, borderColor: color.line, borderWidth: 1, boxShadow: shadow,pointerEvents: "block", positionTryFallbacks: "flip-block" }}
    >
      <Row style={{ padding: { left: 8, top: 2, bottom: 4 }, pointerEvents: "none" }}>
        <Text size={11.5} weight={650} color={color.faint}>{t("Frequent folders")}</Text>
      </Row>
      {props.folders.map((path, index) => (
        <Row key={path} id={`${props.id}-row-${index}`} gap={2} align="center" style={{ radius: radius.control - 2, background: index === props.pick ? color.hover : "transparent", hover: { background: color.hover } }}>
          <Pressable
            id={`${props.id}-${index}`}
            focusable={false}
            flex={1}
            control={{ role: "option", label: t("Go to {path}", { path }), selected: index === props.pick }}
            onClick={() => props.onGo(path)}
            style={{ minWidth: 0, minHeight: 30, padding: { left: 8, right: 4 }, justify: "center", cursor: "pointer" }}
          >
            <Row gap={8} align="center" style={{ minWidth: 0, pointerEvents: "none" }}>
              <Glyph name="folder" size={13} color={color.accent} />
              <Text size={12.5} color={color.text} style={{ ...mono, flex: 1, whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden", minWidth: 0 }}>{path}</Text>
            </Row>
          </Pressable>
          <Pressable
            id={`${props.id}-remove-${index}`}
            focusable={false}
            control={{ role: "button", label: t("Remove {path} from the history", { path }) }}
            onClick={() => { props.onForget(path); refresh(); }}
            style={{ width: 26, height: 26, shrink: 0, align: "center", justify: "center", radius: radius.control - 2, cursor: "pointer", hover: { background: color.lineStrong } }}
          >
            <Row style={{ pointerEvents: "none" }}><Glyph name="x" size={13} color={color.muted} /></Row>
          </Pressable>
        </Row>
      ))}
    </Column>
  );
}
