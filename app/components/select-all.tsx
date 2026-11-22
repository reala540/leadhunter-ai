"use client";

import { useEffect, useState } from "react";

// "Select all on this page" plus a live count for the checkboxes named `name` that belong to the same form
// (inside it, or linked to it with the form attribute).
export function SelectAll({ name, showCount = true }: { name: string; showCount?: boolean }) {
  const [count, setCount] = useState(0);
  const [total, setTotal] = useState(0);
  const [anchor, setAnchor] = useState<HTMLInputElement | null>(null);
  const boxes = () => anchor?.form ? [...anchor.form.elements].filter((element): element is HTMLInputElement =>
    element instanceof HTMLInputElement && element.type === "checkbox" && element.name === name) : [];
  useEffect(() => {
    if (!anchor?.form) return;
    const update = () => {
      const all = anchor.form ? [...anchor.form.elements].filter((element): element is HTMLInputElement =>
        element instanceof HTMLInputElement && element.type === "checkbox" && element.name === name) : [];
      setTotal(all.length);
      setCount(all.filter((box) => box.checked).length);
    };
    update();
    document.addEventListener("change", update);
    return () => document.removeEventListener("change", update);
  }, [anchor, name]);
  return <label className="flex-row items-center gap-2 font-semibold">
    <input ref={setAnchor} type="checkbox" className="h-5 w-5" checked={total > 0 && count === total}
      onChange={(event) => {
        for (const box of boxes()) box.checked = event.target.checked;
        setCount(event.target.checked ? total : 0);
        // Let others that follow the ticks (e.g. the selection kept across pages) know they changed.
        anchor?.form?.dispatchEvent(new Event("change", { bubbles: true }));
      }} />
    Select all on this page{showCount && <span className="font-normal" aria-live="polite"> ({count} selected)</span>}
  </label>;
}
