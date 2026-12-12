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

// Paseo 0.20 has no draft pill slot. On desktop keep the SDK control and its
// composer context, moving only our own wrapper next to this draft's Import
// session button. A sheet, fullscreen draft or unfamiliar layout stays inline.
export function placeAccountControl(home: unknown, draft: boolean, border: string, surface1: string) {
  if (Platform.OS !== "web" || typeof HTMLElement === "undefined" || !(home instanceof HTMLElement)) return;
  const control = home.firstElementChild;
  const slot = home.closest('[data-testid="plugin-toolbar-items"]');
  if (!(control instanceof HTMLElement) || !slot) return;
  // Bound a long account label without constraining the overflow sheet.
  control.style.maxWidth = "140px";
  if (!draft) return;
  const rail = slot.closest('[data-chat-rail-lane="true"]');
  const stack = rail?.parentElement?.parentElement;
  if (!rail || !stack || typeof MutationObserver === "undefined") return;
  const place = () => {
    const row = rail.parentElement?.previousElementSibling;
    const button = row?.matches('[data-chat-rail-lane="true"]')
      ? row.querySelector('[data-testid="composer-import-agent-pill"]') : null;
    const target = button?.parentElement?.parentElement;
    const next = target ?? home;
    if (control.parentElement !== next) next.appendChild(control);
    // A zero-width slot deactivates the SDK menu even if its trigger is visible.
    home.style.width = target ? "1px" : "";
    const style = control.style;
    style.display = target && slot.getAttribute("aria-hidden") === "true" ? "none" : "flex";
    style.marginInlineStart = target ? "8px" : "";
    style.border = target ? "1px solid " + border : "";
    style.backgroundColor = target ? surface1 : "";
    style.maxWidth = target ? "min(240px, 45%)" : "140px";
  };
  const observer = new MutationObserver(place);
  observer.observe(stack, { childList: true });
  observer.observe(slot, { attributes: true, attributeFilter: ["aria-hidden"] });
  place();
  return () => {
    observer.disconnect();
    if (control.parentElement !== home) home.appendChild(control);
  };
}
