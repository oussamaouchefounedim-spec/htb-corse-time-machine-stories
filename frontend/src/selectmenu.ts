/**
 * Native <select> dropdowns cannot be capped in CSS. Wrap each one in a button +
 * list (max-height 500 px, scroll) while keeping the original select in the DOM
 * so existing change listeners and form fields keep working.
 */

const enhanced = new WeakSet<HTMLSelectElement>();
let openMenu: HTMLUListElement | undefined;

const valueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!;

export function enhanceSelects(root: ParentNode = document) {
  root.querySelectorAll("select").forEach((el) => enhanceSelect(el as HTMLSelectElement));
}

export function watchSelects() {
  enhanceSelects();
  new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n instanceof HTMLSelectElement) enhanceSelect(n);
        else if (n instanceof HTMLElement) enhanceSelects(n);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
}

function enhanceSelect(sel: HTMLSelectElement) {
  if (enhanced.has(sel) || sel.multiple || sel.size > 1) return;
  enhanced.add(sel);

  const wrap = document.createElement("div");
  wrap.className = "sel";
  sel.classList.add("sel-native");
  sel.parentNode!.insertBefore(wrap, sel);
  wrap.appendChild(sel);

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "sel-btn";
  btn.setAttribute("aria-haspopup", "listbox");
  btn.setAttribute("aria-expanded", "false");
  if (sel.id) btn.id = `${sel.id}-btn`;
  const labelled = sel.getAttribute("aria-label");
  if (labelled) btn.setAttribute("aria-label", labelled);

  const list = document.createElement("ul");
  list.className = "sel-list";
  list.hidden = true;
  list.setAttribute("role", "listbox");
  list.id = sel.id ? `${sel.id}-list` : `sel-list-${Math.random().toString(36).slice(2, 8)}`;
  btn.setAttribute("aria-controls", list.id);

  wrap.append(btn, list);

  const sync = () => {
    const opt = sel.selectedOptions[0];
    btn.textContent = opt?.text ?? "—";
    list.querySelectorAll<HTMLElement>("[role=option]").forEach((li) => {
      li.setAttribute("aria-selected", String(li.dataset.value === sel.value));
    });
  };

  const fill = () => {
    list.innerHTML = "";
    for (const opt of sel.options) {
      const li = document.createElement("li");
      li.setAttribute("role", "option");
      li.tabIndex = -1;
      li.dataset.value = opt.value;
      li.textContent = opt.text;
      if (opt.disabled) li.setAttribute("aria-disabled", "true");
      list.appendChild(li);
    }
    sync();
  };

  const close = () => {
    if (list.hidden) return;
    list.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    if (openMenu === list) openMenu = undefined;
  };

  const place = () => {
    const r = btn.getBoundingClientRect();
    const max = 500;
    const spaceBelow = window.innerHeight - r.bottom - 8;
    const spaceAbove = r.top - 8;
    const openUp = spaceBelow < Math.min(max, list.scrollHeight) && spaceAbove > spaceBelow;
    list.style.left = `${Math.round(r.left)}px`;
    list.style.width = `${Math.round(Math.max(r.width, 160))}px`;
    list.style.maxHeight = `${Math.min(max, openUp ? spaceAbove : spaceBelow)}px`;
    if (openUp) {
      list.style.top = "auto";
      list.style.bottom = `${Math.round(window.innerHeight - r.top)}px`;
    } else {
      list.style.bottom = "auto";
      list.style.top = `${Math.round(r.bottom)}px`;
    }
  };

  const open = () => {
    if (!list.hidden) return;
    openMenu?.dispatchEvent(new Event("sel-close"));
    fill();
    document.body.appendChild(list);
    list.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    openMenu = list;
    place();
    list.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  };

  list.addEventListener("sel-close", close);

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (list.hidden) open();
    else close();
  });

  list.addEventListener("click", (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>("[role=option]");
    if (!li || li.getAttribute("aria-disabled") === "true") return;
    sel.value = li.dataset.value ?? "";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    sync();
    close();
    btn.focus();
  });

  btn.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      open();
      (list.querySelector<HTMLElement>('[aria-selected="true"]') ?? list.firstElementChild as HTMLElement | null)?.focus?.();
    }
  });

  list.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      btn.focus();
    }
  });

  Object.defineProperty(sel, "value", {
    get() {
      return valueDesc.get!.call(this) as string;
    },
    set(v: string) {
      valueDesc.set!.call(this, v);
      sync();
    },
    configurable: true,
  });

  new MutationObserver(fill).observe(sel, { childList: true, subtree: true });
  fill();
}

document.addEventListener("pointerdown", (e) => {
  if (!openMenu) return;
  const t = e.target as Node;
  if (openMenu.contains(t)) return;
  const btn = document.querySelector(`[aria-controls="${openMenu.id}"]`);
  if (btn?.contains(t)) return;
  openMenu.dispatchEvent(new Event("sel-close"));
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && openMenu) openMenu.dispatchEvent(new Event("sel-close"));
});

window.addEventListener("resize", () => openMenu?.dispatchEvent(new Event("sel-close")));
window.addEventListener("scroll", (e) => {
  if (openMenu && (e.target === openMenu || (e.target instanceof Node && openMenu.contains(e.target)))) return;
  openMenu?.dispatchEvent(new Event("sel-close"));
}, true);
