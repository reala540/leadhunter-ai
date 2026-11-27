"use client";

import { useEffect, useRef, useState } from "react";

// Ticks that add up across result pages: every ticked box (named `name`) in this form is remembered in the browser
// tab, re-ticked when you come back to its page, and sent with the form even from another page. Submitting the form
// (Save, Deep research) uses all of them and starts a fresh selection.
// validIds: everything in the current list; ticks for anything else (removed since, or from another list) are dropped.
// The selection is also cleared once a bulk action has run on it.
export function PersistentSelection({ name, storageKey, validIds }: { name: string; storageKey: string; validIds?: string[] }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [visible, setVisible] = useState<string[]>([]);

  useEffect(() => {
    const form = anchor.current?.closest("form");
    if (!form) return;
    const valid = validIds ? new Set(validIds) : null;
    const read = (): string[] => {
      try { return (JSON.parse(sessionStorage.getItem(storageKey) ?? "[]") as string[]).filter((id) => !valid || valid.has(id)); } catch { return []; }
    };
    const write = (ids: string[]) => { try { sessionStorage.setItem(storageKey, JSON.stringify(ids)); } catch { /* private mode */ } };
    const boxes = () => [...form.elements].filter((element): element is HTMLInputElement =>
      element instanceof HTMLInputElement && element.type === "checkbox" && element.name === name && !element.disabled);
    // Re-tick this page's boxes that were ticked before.
    const remembered = new Set(read());
    for (const box of boxes()) if (remembered.has(box.value)) box.checked = true;
    const sync = () => {
      const ids = new Set(read());
      for (const box of boxes()) { if (box.checked) ids.add(box.value); else ids.delete(box.value); }
      write([...ids]);
      setSelected([...ids]);
      setVisible(boxes().map((box) => box.value));
    };
    sync();
    const onSubmit = () => { setTimeout(() => write([]), 0); };
    // Boxes can sit outside the form element and belong to it through the form attribute, so their changes are
    // heard at page level.
    const onChange = (event: Event) => {
      const target = event.target;
      if (target === form || (target instanceof HTMLInputElement && target.form === form)) sync();
    };
    const onDone = () => {
      write([]);
      for (const box of boxes()) box.checked = false;
      setSelected([]);
    };
    document.addEventListener("change", onChange);
    // Tell "Select all on this page" (and the counts) about the boxes ticked again above.
    const told = setTimeout(() => form.dispatchEvent(new Event("change", { bubbles: true })), 0);
    form.addEventListener("submit", onSubmit);
    window.addEventListener("leadhunter:selection-done", onDone);
    return () => {
      clearTimeout(told);
      document.removeEventListener("change", onChange); form.removeEventListener("submit", onSubmit);
      window.removeEventListener("leadhunter:selection-done", onDone);
    };
  }, [name, storageKey, validIds]);

  const clear = () => {
    try { sessionStorage.removeItem(storageKey); } catch { /* private mode */ }
    const form = anchor.current?.closest("form");
    for (const element of form ? [...form.elements] : []) if (element instanceof HTMLInputElement && element.name === name) element.checked = false;
    setSelected([]);
  };
  const elsewhere = selected.filter((id) => !visible.includes(id));
  return <span ref={anchor} className="flex flex-wrap items-center gap-2 text-sm">
    {/* Ticks from other pages travel with the form. */}
    {elsewhere.map((id) => <input key={id} type="hidden" name={name} value={id} />)}
    <strong aria-live="polite">{selected.length} selected{elsewhere.length ? ` (${elsewhere.length} on other pages)` : ""}</strong>
    {selected.length > 0 && <button type="button" className="small secondary" onClick={clear}>Clear selection</button>}
  </span>;
}
