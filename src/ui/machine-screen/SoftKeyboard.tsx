import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/button";
import { ActionRow } from "@/components/pane";
import type { Keyboard } from "./keyboard";
import { changeOf } from "./soft-text";

/** Phones only say that Backspace was pressed when there is something. */
const START = "\n";
const MOST = 200;

const HELD = [
  { name: "Ctrl", key: "ControlLeft" },
  { name: "Alt", key: "AltLeft" },
] as const;
const TAPPED = [
  { name: "Esc", key: "Escape" },
  { name: "Tab", key: "Tab" },
  { name: "←", key: "ArrowLeft" },
  { name: "↑", key: "ArrowUp" },
  { name: "↓", key: "ArrowDown" },
  { name: "→", key: "ArrowRight" },
] as const;

/** The key that types a letter or digit, for Ctrl+C and the like. */
function keyOf(letter: string): string | null {
  if (/^[a-z]$/i.test(letter)) return `Key${letter.toUpperCase()}`;
  if (/^\d$/.test(letter)) return `Digit${letter}`;
  return null;
}

/**
 * Opens the keyboard of a phone. What it types arrives as text, with accents,
 * emoji and corrected words, and the keys phones don't have are in a row.
 */
export function SoftKeyboard({ keyboard }: { keyboard: Keyboard }) {
  const { t } = useTranslation();
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const before = useRef(START);
  const [held, setHeld] = useState<readonly string[]>([]);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    box.value = before.current = START;
    box.focus({ preventScroll: true });
  }, []);

  const chord = (key: string) => {
    keyboard.chord([...held, key]);
    setHeld([]);
  };
  const type = (text: string) => {
    if (held.length > 0) {
      const key = keyOf(text);
      setHeld([]);
      if (key) return keyboard.chord([...held, key]);
    }
    for (const part of text.split(/(\n|\t)/)) {
      if (part === "\n") keyboard.chord(["Enter"]);
      else if (part === "\t") keyboard.chord(["Tab"]);
      else if (part) keyboard.send({ type: "text", text: part });
    }
  };
  const read = (isDone: boolean) => {
    const box = boxRef.current;
    if (!box) return;
    const { erase, text } = changeOf(before.current, box.value);
    for (let i = 0; i < erase; i++) keyboard.chord(["Backspace"]);
    if (text) type(text);
    before.current = box.value;
    const isWorn = !box.value.startsWith(START) || box.value.length > MOST;
    if (isDone && isWorn) box.value = before.current = START;
  };

  return (
    <ActionRow
      edge="top"
      aria-label={t("screen.keyboard")}
      // A tap on a key would close the keyboard of the phone.
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
    >
      <textarea
        ref={boxRef}
        data-soft-keyboard=""
        aria-label={t("screen.typing")}
        autoCapitalize="off"
        autoComplete="off"
        spellCheck={false}
        rows={1}
        className="pointer-events-none absolute size-1 resize-none opacity-0"
        onInput={(event) => {
          read(!(event.nativeEvent as InputEvent).isComposing);
        }}
        onCompositionEnd={() => read(true)}
      />
      {HELD.map(({ name, key }) => (
        <Button
          key={key}
          variant="ghost"
          aria-pressed={held.includes(key)}
          onClick={() =>
            setHeld((now) =>
              now.includes(key) ? now.filter((k) => k !== key) : [...now, key],
            )
          }
        >
          {name}
        </Button>
      ))}
      {TAPPED.map(({ name, key }) => (
        <Button key={key} variant="ghost" onClick={() => chord(key)}>
          {name}
        </Button>
      ))}
    </ActionRow>
  );
}
