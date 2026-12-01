import { Column, Row, Text } from "@tarve/core";
import { answerEdit, editPrompts } from "../state/store";
import { Action, Dialog, Hint, Label, dialogWidth, mono } from "../ui/kit";
import { color } from "../ui/tokens";
import { t } from "../i18n";

/** A copy opened in the editor was saved: upload it over the original, leave it, or stop watching it. */
export function EditedFileDialog() {
  const open = editPrompts[0];
  const path = { ...mono, fontSize: 12.5, minWidth: 0 };
  return (
    <Dialog
      open={open !== undefined}
      onOpenChange={next => { if (!next && open) answerEdit(open, "ignore"); }}
      title={open ? t("{name} was changed", { name: open.name }) : ""}
      width={dialogWidth(480)}
      closeOnEscape
      footer={
        <Row gap={8} justify="end">
          <Action label={t("Stop watching")} onClick={() => { if (open) answerEdit(open, "stop"); }} />
          <Action label={t("Ignore")} onClick={() => { if (open) answerEdit(open, "ignore"); }} />
          <Action tone="primary" icon="upload" label={t("Upload")} onClick={() => { if (open) answerEdit(open, "upload"); }} />
        </Row>
      }
    >
      {open ? (
        <Column gap={12}>
          <Text size={13} color={color.text}>{t("The copy opened in the editor was saved. Upload it over the file on the server?")}</Text>
          <Column gap={4}>
            <Label>{t("Local file")}</Label>
            <Text size={12.5} color={color.text} style={path}>{open.local}</Text>
          </Column>
          <Column gap={4}>
            <Label>{t("Remote file")}</Label>
            <Text size={12.5} color={color.text} style={path}>{open.remote}</Text>
          </Column>
          <Hint>{t("Ignore asks again on the next save; Stop watching does not.")}</Hint>
        </Column>
      ) : null}
    </Dialog>
  );
}
