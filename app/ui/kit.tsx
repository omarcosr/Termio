import { Column, Input, Modal, Pressable, Row, Text, Tooltip, viewport, type InputType, type Style, type VNode } from "@tarve/core";
import { Glyph, type IconId } from "./icons";
import { color, font, radius } from "./tokens";
import { locale, t } from "../i18n";

export const mono: Style = { fontFamily: font.mono };

/**
 * A phone or a narrow window (Android hands the app the area between the system bars): under
 * 720 px wide the layout drops side panels, fixed columns and desktop-only controls. Reading it
 * inside a view re-renders that view on rotation or resize.
 */
export function compact(): boolean {
  return viewport().width < 720;
}

/** A finger rather than a mouse: hover-only controls have to stay visible. */
export function touch(): boolean {
  return viewport().pointer === "coarse" || process.env.TERMIO_TOUCH === "1";
}

/** Android: no ssh-agent, no other programs' host files, no bundled termio-agent, no .exe shells. */
export const ANDROID = (process.platform as string) === "android";
export const WINDOWS = process.platform === "win32";

/** The side padding of a page: tighter on a narrow screen. */
export function gutter(): number {
  return compact() ? 14 : 28;
}

/** A dialog width that leaves a margin on a narrow screen. */
export function dialogWidth(wide: number): number {
  return Math.max(240, Math.min(wide, viewport().width - 48));
}

export function Label({ children }: { children: string }) {
  return <Text size={12} weight={600} color={color.muted}>{children}</Text>;
}

/**
 * A line of text in the UI font and in `mono` together. Each font puts its baseline at another
 * height in its box, so centred mono text sits about a pixel and a half above UI text. Here texts
 * share a baseline, set by an invisible UI-font strut as tall as the line: where a centred UI text
 * of `size` has it, so this line also matches lone UI text around it. Children that are not text
 * need `alignSelf: "center"`.
 */
export function TextLine(props: { height: number; gap?: number; size?: number; flex?: number | string; style?: Style; children: unknown }) {
  const gap = props.gap ?? 0;
  const size = props.size ?? 11.5;
  return (
    <Row flex={props.flex} gap={gap} align="baseline" style={{ height: props.height, ...props.style }}>
      {/* Not zero wide: layout leaves a zero-wide item's negative margin out of the row's own width. */}
      <Text size={size} style={{ width: 1, shrink: 0, lineHeight: props.height / size, margin: { right: -1 - gap } }}>{"\u200b"}</Text>
      {props.children as never}
    </Row>
  );
}

/**
 * First child of a wrapping row whose fixed height hides its second line: with this empty item
 * first, even the first real item wraps away whole when it does not fit, instead of being cut.
 */
export function DropLead({ height = 22 }: { height?: number }) {
  return <Row style={{ width: 0, height, shrink: 0 }} />;
}

export function Hint({ children, tone = "muted" }: { children: string; tone?: "muted" | "danger" }) {
  return <Text size={12} color={tone === "danger" ? color.danger : color.faint}>{children}</Text>;
}

const inputStyle = (): Style => ({
  cursor: "text",
  height: 34,
  background: color.canvas,
  borderColor: color.line,
  borderWidth: 1,
  radius: radius.control,
  foreground: color.text,
  padding: { left: 10, right: 10 },
  fontSize: 13,
  focus: { borderColor: color.accent, outlineWidth: 0 },
  hover: { borderColor: color.lineStrong },
});

export function Field(props: {
  id?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  placeholder?: string;
  type?: InputType;
  hint?: string;
  monospace?: boolean;
  grow?: number;
}) {
  return (
    <Column gap={6} flex={props.grow} style={{ minWidth: 0 }}>
      <Label>{props.label}</Label>
      <Input
        id={props.id}
        type={props.type}
        value={props.value}
        placeholder={props.placeholder}
        onChange={props.onChange}
        onSubmit={() => props.onSubmit?.()}
        style={{ ...inputStyle(), minWidth: 0, ...(props.monospace ? { ...mono, fontSize: 12.5 } : {}) }}
      />
      {props.hint ? <Hint>{props.hint}</Hint> : null}
    </Column>
  );
}

export function TextField(props: { id?: string; value: string; onChange: (value: string) => void; onSubmit?: (value: string) => void; onEscape?: () => void; placeholder?: string; type?: InputType; style?: Style; autoFocus?: boolean }) {
  return <Input id={props.id} autoFocus={props.autoFocus} onEscape={props.onEscape} type={props.type} value={props.value} placeholder={props.placeholder} onChange={props.onChange} onSubmit={value => props.onSubmit?.(value)} style={{ ...inputStyle(), minWidth: 0, ...props.style }} />;
}

type Tone = "primary" | "quiet" | "danger";

// A function, not a constant: the palette changes with the colour scheme.
const buttonTones = (): Record<Tone, Style> => ({
  primary: { background: color.accent, foreground: color.accentInk, hover: { background: color.accentHover }, active: { background: color.accentHover, opacity: 0.85, transform: "scale(0.97)" } },
  quiet: { background: color.raised, foreground: color.text, borderColor: color.line, borderWidth: 1, hover: { background: color.hover, borderColor: color.lineStrong }, active: { background: color.hover, borderColor: color.lineStrong, opacity: 0.8, transform: "scale(0.97)" } },
  danger: { background: "transparent", foreground: color.danger, borderColor: color.line, borderWidth: 1, hover: { background: color.dangerSoft, borderColor: color.danger }, active: { background: color.dangerSoft, borderColor: color.danger, opacity: 0.8, transform: "scale(0.97)" } },
});

/** `busy`: the action is running — a spinner replaces the icon and further clicks are ignored. */
export function Action(props: { label: string; onClick: () => void; tone?: Tone; icon?: IconId; disabled?: boolean; busy?: boolean; shortcut?: string }) {
  const tone = buttonTones()[props.tone ?? "quiet"];
  const ink = String(tone.foreground);
  return (
    <Pressable
      onClick={props.disabled || props.busy ? undefined : props.onClick}
      disabled={props.disabled}
      focusable
      style={{
        height: 34,
        shrink: 0,
        padding: { left: 12, right: 12 },
        radius: radius.control,
        direction: "row",
        align: "center",
        cursor: props.disabled || props.busy ? "default" : "pointer",
        opacity: props.disabled ? 0.45 : 1,
        transition: { all: { duration: 120, easing: "easeOut" } },
        focusVisible: { outlineWidth: 2, outlineColor: color.accent },
        ...tone,
      }}
    >
      <TextLine height={34} size={13} gap={8}>
        {props.busy ? <Row style={{ width: 15, height: 15, spin: 800, alignSelf: "center" }}><Glyph name="loader" size={15} color={ink} strokeWidth={2.25} /></Row> : props.icon ? <Glyph name={props.icon} size={15} color={ink} style={{ alignSelf: "center" }} /> : null}
        <Text size={13} weight={600} color={ink} style={{ whiteSpace: "nowrap" }}>{props.label}</Text>
        {props.shortcut ? <Text size={11} color={props.tone === "primary" ? color.accentInk : color.faint} style={mono}>{props.shortcut}</Text> : null}
      </TextLine>
    </Pressable>
  );
}

/** `id` tells apart icons that share a label on screen (one per row): a tooltip opens by its id. */
export function IconAction(props: { icon: IconId; label: string; onClick: () => void; size?: number; color?: string; focusable?: boolean; onContextMenu?: (position: { x: number; y: number }) => void; id?: string }) {
  const button = (
    <Pressable
      onClick={props.onClick}
      onContextMenu={props.onContextMenu}
      focusable={props.focusable ?? true}
      control={{ role: "button", label: props.label }}
      style={{
        width: props.size ?? 30,
        height: props.size ?? 30,
        shrink: 0,
        radius: radius.control,
        align: "center",
        justify: "center",
        cursor: "pointer",
        hover: { background: color.hover },
        active: { background: color.lineStrong, transform: "scale(0.92)" },
        transition: { all: { duration: 100, easing: "easeOut" } },
        focusVisible: { outlineWidth: 2, outlineColor: color.accent },
      }}
    >
      <Glyph name={props.icon} size={15} color={props.color ?? color.muted} />
    </Pressable>
  );
  if (touch()) return button;
  return <Tooltip id={`tip:${props.id ?? props.label}`} side="bottom" trigger={button} content={props.label} style={{ shrink: 0 }} />;
}

/**
 * A dialog. tarve nests the panel inside its clickable overlay, so everything in it would inherit
 * the hand cursor; `auto` stops that while fields keep the text cursor and buttons the hand.
 */
export function Dialog(props: Parameters<typeof Modal>[0]) {
  return <Modal {...props} style={{ ...props.style, cursor: "auto" }} />;
}

/** A tooltip over something that only informs: tarve wraps such a trigger in a Pressable, which shows the hand cursor. */
export function InfoTip(props: { id: string; trigger: VNode; content: string; side?: Parameters<typeof Tooltip>[0]["side"]; style?: Style }) {
  return (
    <Tooltip
      id={props.id}
      style={props.style}
      side={props.side ?? "top"}
      content={props.content}
      trigger={<Pressable focusable={false} control={{ role: "button", label: props.content }} style={{ cursor: "default", background: "#00000000" }}>{props.trigger}</Pressable>}
    />
  );
}

/** A two-option or few-option switch, for choices that fit on one line. */
export function Segments<T extends string>(props: { value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void }) {
  return (
    <Row style={{ background: color.canvas, borderColor: color.line, borderWidth: 1, radius: radius.control, padding: 3, gap: 2 }}>
      {props.options.map(option => {
        const active = option.value === props.value;
        return (
          <Pressable
            key={option.value}
            onClick={active ? undefined : () => props.onChange(option.value)}
            focusable
            style={{
              height: 26,
              shrink: 0,
              padding: { left: 10, right: 10 },
              radius: radius.control - 2,
              align: "center",
              justify: "center",
              cursor: active ? "default" : "pointer",
              background: active ? color.raised : "transparent",
              hover: { background: active ? color.raised : color.hover },
              active: active ? undefined : { background: color.lineStrong },
            }}
          >
            <Text size={12} weight={600} color={active ? color.text : color.muted} style={{ whiteSpace: "nowrap" }}>{option.label}</Text>
          </Pressable>
        );
      })}
    </Row>
  );
}

export function Divider() {
  return <Row style={{ height: 1, background: color.line }} />;
}

export function relativeTime(at?: number): string {
  if (!at) return t("never");
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 60) return t("just now");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t("{count} min ago", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t("{count} h ago", { count: hours });
  const days = Math.round(hours / 24);
  return days < 30 ? t("{count} d ago", { count: days }) : new Date(at).toLocaleDateString(locale());
}
