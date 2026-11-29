import { expect, test } from "bun:test";
import { fontOptions } from "./Settings";
import { chosenFont, type FontEntry } from "../state/store";

const entry = (name: string, family: string, weight: number, installed: boolean, installable = false): FontEntry => ({ name, family, weight, installed, installable });
const fonts = [
  entry("Consolas", "Consolas", 400, true),
  entry("Inconsolata-g", "Inconsolata-g", 400, false),
  entry("Source Code Pro", "Source Code Pro", 400, true),
  entry("Source Code Pro Medium", "Source Code Pro", 500, false, true),
];

test("the font picker offers every entry and says which are missing and why", () => {
  const options = fontOptions("Consolas", undefined, fonts);
  expect(options.map(option => option.value)).toEqual(fonts.map(font => font.name));
  const label = (name: string) => options.find(option => option.value === name)!.label;
  expect(label("Consolas")).toBe("Consolas");
  expect(label("Source Code Pro Medium")).not.toBe("Source Code Pro Medium");
  expect(label("Inconsolata-g").replace("Inconsolata-g", "")).not.toBe(label("Source Code Pro Medium").replace("Source Code Pro Medium", ""));
});

test("a saved family and weight select their entry; a family the picker lacks stays listed, marked", () => {
  expect(chosenFont("Source Code Pro", 500, fonts)?.name).toBe("Source Code Pro Medium");
  expect(chosenFont("source code pro", undefined, fonts)?.name).toBe("Source Code Pro");
  expect(fontOptions("consolas", 400, fonts)).toHaveLength(fonts.length);
  const missing = fontOptions("JetBrains Mono", undefined, fonts);
  expect(missing.map(option => option.value)).toEqual(["JetBrains Mono", ...fonts.map(font => font.name)]);
  expect(missing[0]!.label).not.toBe("JetBrains Mono");
});
