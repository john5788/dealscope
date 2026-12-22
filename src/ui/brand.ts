// SPDX-License-Identifier: AGPL-3.0-or-later
// Dealscope's mark next to its name: the top left of the app and the sign-in pages.
import { type Child, h } from "./dom.ts";

/** The mark (the dark version in dark mode) and the name. The mark is decoration: the name says it. */
export function brand(): Child[] {
  return [
    h(
      "picture",
      { class: "brand-mark" },
      h("source", { srcset: "/logo-dark.svg", media: "(prefers-color-scheme: dark)" }),
      h("img", { src: "/favicon.svg", alt: "", width: "24", height: "24" }),
    ),
    "Dealscope",
  ];
}
