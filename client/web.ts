/// <reference lib="dom" />
import { Linking, Platform } from "react-native";

// Keep browser globals inside this platform adapter, as required by the plugin SDK.
declare const window: { open(url: string, target: string, features: string): unknown };
declare const navigator: { readonly userAgent: string };

/** The desktop renderer has no public SDK API for opening the system browser. */
export function prefersCopiedLink(): boolean {
  return Platform.OS === "web" && /\bElectron\/\d/i.test(navigator.userAgent);
}

export async function openExternal(url: string): Promise<void> {
  if (prefersCopiedLink()) throw new Error("Copy the sign-in link and open it in your browser.");
  if (Platform.OS === "web") {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  await Linking.openURL(url);
}

// A toolbar Select keeps its larger type and glyph when it changes rows.
// Read the adjacent pill's actual sizes so the user's font scaling is respected.
function matchImportPill(control: HTMLElement, button: HTMLElement, line: HTMLElement) {
  const trigger = control.querySelector<HTMLElement>('[role="button"]');
  const row = trigger?.firstElementChild;
  const glyph = row?.firstElementChild;
  const label = glyph?.nextElementSibling;
  // React Native Web marks Text with dir. In New workspace its display: contents
  // wrapper inherits the browser's button font instead of the visible label's.
  const source = button.querySelector("[dir]") ?? button.lastElementChild;
  if (!trigger || !(row instanceof HTMLElement) || !(glyph instanceof HTMLElement) ||
      !(label instanceof HTMLElement) || !source) return;

  const pill = getComputedStyle(button);
  const text = getComputedStyle(source);
  const icon = glyph.querySelector("svg");
  const sourceIcon = button.querySelector("svg");
  const size = sourceIcon ? getComputedStyle(sourceIcon).width : "14px";
  const undo: Array<() => void> = [];
  function set(node: HTMLElement | SVGElement, key: string, value: string) {
    const previous = node.style.getPropertyValue(key);
    node.style.setProperty(key, value);
    undo.push(() => node.style.setProperty(key, previous));
  }
  // Let whole pills wrap first. A single account longer than the entire
  // row can then break inside the label, including an unbroken email address.
  set(line, "flex-direction", "row");
  set(line, "flex-wrap", "wrap");
  set(line, "align-items", "center");
  set(line, "gap", "8px");
  set(label, "white-space", "normal");
  set(label, "overflow-wrap", "anywhere");
  set(label, "text-overflow", "clip");
  set(label, "min-width", "0");
  set(label, "font-family", text.fontFamily);
  set(label, "font-size", text.fontSize);
  set(label, "letter-spacing", text.letterSpacing);
  set(label, "font-weight", text.fontWeight);
  set(label, "line-height", text.lineHeight);
  set(trigger, "height", "auto");
  set(trigger, "min-height", "calc(" + pill.height + " - 2px)");
  set(trigger, "padding-block", "3px");
  set(trigger, "padding-inline", pill.paddingInline);
  set(glyph, "margin-inline-end", "calc(" + pill.columnGap + " - " + getComputedStyle(row).columnGap + ")");
  set(glyph, "width", size);
  set(glyph, "height", size);
  if (icon) { set(icon, "width", size); set(icon, "height", size); }
  set(control, "border-color", pill.borderColor);
  set(control, "background-color", pill.backgroundColor);
  return () => { for (const restore of undo) restore(); };
}

// Paseo 0.20 exposes pills only on existing agents. The import action sits
// just before a draft and just after a New workspace composer. Keep the same
// SDK select and metadata owner in both layouts. Never search across forms.
export function placeAccountControl(home: unknown, draft: boolean, border: string, surface1: string) {
  if (Platform.OS !== "web" || typeof HTMLElement === "undefined" || !(home instanceof HTMLElement)) return;
  const control = home.firstElementChild;
  const slot = home.closest('[data-testid="plugin-toolbar-items"]');
  if (!(control instanceof HTMLElement) || !slot) return;
  // Bound a long account label without constraining the overflow sheet.
  control.style.maxWidth = "140px";
  const rail = slot.closest('[data-chat-rail-lane="true"]');
  const stack = rail?.parentElement?.parentElement;
  if (!rail || !stack || typeof MutationObserver === "undefined") return;
  let restore: (() => void) | undefined;
  const place = () => {
    restore?.();
    const composer = rail.parentElement;
    const row = draft ? composer?.previousElementSibling : composer?.nextElementSibling;
    const button = draft
      ? row?.querySelector('[data-testid="composer-import-agent-pill"]')
      : row?.querySelector('[data-testid="new-workspace-import-session"]');
    const target = draft ? button?.parentElement?.parentElement : button?.parentElement;
    const next = target ?? home;
    if (control.parentElement !== next) next.appendChild(control);
    // A zero-width slot deactivates the SDK menu even if its trigger is visible.
    home.style.width = target ? "1px" : "";
    const style = control.style;
    style.display = target && slot.getAttribute("aria-hidden") === "true" ? "none" : "flex";
    style.border = target ? "1px solid " + border : "";
    style.backgroundColor = target ? surface1 : "";
    style.maxWidth = target ? "100%" : "140px";
    restore = target && button instanceof HTMLElement ? matchImportPill(control, button, target) : undefined;
  };
  const observer = new MutationObserver(place);
  observer.observe(stack, { childList: true });
  observer.observe(slot, { attributes: true, attributeFilter: ["aria-hidden"] });
  place();
  return () => {
    observer.disconnect();
    restore?.();
    if (control.parentElement !== home) home.appendChild(control);
  };
}

// Focus from the SDK's portalled search box bubbles through this picker.
// Scope the rules to its menu, including rows mounted later by a search.
export function fitAccountMenu(event: { target: unknown }) {
  if (typeof Element === "undefined" || !(event.target instanceof Element)) return;
  const menu = event.target.closest<HTMLElement>('[data-testid="combobox-desktop-container"]');
  if (!menu || menu.hasAttribute("data-start-account-menu")) return;
  const style = menu.ownerDocument.createElement("style");
  style.textContent = `
    [data-start-account-menu] {
      min-width: min(320px, 100vw - 32px) !important;
      max-width: min(560px, 100vw - 32px) !important;
    }
    [data-start-account-menu] [role=option] > :first-child {
      min-width: 0;
      flex-wrap: wrap;
    }
    [data-start-account-menu] [role=option] > :first-child > [dir] {
      max-width: 100%;
      white-space: normal;
      overflow-wrap: anywhere;
      text-overflow: clip;
    }
  `;
  menu.setAttribute("data-start-account-menu", "");
  menu.appendChild(style);
}
