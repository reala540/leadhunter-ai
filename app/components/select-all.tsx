"use client";

import { useEffect, useState } from "react";

// "Select all on this page" plus a live count for the checkboxes named `name` inside the same form.
export function SelectAll({ name }: { name: string }) {
  const [count, setCount] = useState(0);
  const [total, setTotal] = useState(0);
  const [anchor, setAnchor] = useState<HTMLInputElement | null>(null);
  const boxes = () => anchor?.form ? [...anchor.form.querySelectorAll<HTMLInputElement>(`input[type=checkbox][name="${name}"]`)] : [];
  useEffect(() => {
    const form = anchor?.form;
    if (!form) return;
    const update = () => {
      const all = [...form.querySelectorAll<HTMLInputElement>(`input[type=checkbox][name="${name}"]`)];
      setTotal(all.length);
      setCount(all.filter((box) => box.checked).length);
    };
    update();
    form.addEventListener("change", update);
    return () => form.removeEventListener("change", update);
  }, [anchor, name]);
  return <label className="flex-row items-center gap-2 font-semibold">
    <input ref={setAnchor} type="checkbox" className="h-5 w-5" checked={total > 0 && count === total}
      onChange={(event) => { for (const box of boxes()) box.checked = event.target.checked; setCount(event.target.checked ? total : 0); }} />
    Select all on this page <span className="font-normal" aria-live="polite">({count} selected)</span>
  </label>;
}
