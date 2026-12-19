// SPDX-License-Identifier: AGPL-3.0-or-later
// The UI's DOM helpers (design §4, "Frontend"): data is always text, links are always checked,
// and the page's own dialogs stand in for the browser's prompts.
import { describe, expect, test } from "bun:test";
import { must, until, useDom } from "../helpers/dom.ts";

useDom();
const dom = () => import("../../src/ui/dom.ts");

describe("h()", () => {
  test("puts data in as text, never as markup", async () => {
    const { h } = await dom();
    const el = h("p", { title: '"><img src=x onerror=alert(1)>' }, "<b>bold</b>", 3, null, false, [
      "a",
      "b",
    ]);
    expect(el.querySelector("b, img")).toBeNull();
    expect(el.textContent).toBe("<b>bold</b>3ab");
    expect(el.getAttribute("title")).toBe('"><img src=x onerror=alert(1)>');
  });

  test("drops unsafe link and image addresses", async () => {
    const { h } = await dom();
    expect(h("a", { href: "javascript:alert(1)" }).hasAttribute("href")).toBe(false);
    expect(h("a", { href: " JavaScript:alert(1)" }).hasAttribute("href")).toBe(false);
    expect(h("img", { src: "data:image/png;base64,AAAA" }).hasAttribute("src")).toBe(false);
    expect(h("a", { href: "//evil.example/x" }).hasAttribute("href")).toBe(false);
    expect(h("a", { href: "https://example.com/a?b=1" }).getAttribute("href")).toBe(
      "https://example.com/a?b=1",
    );
    expect(h("a", { href: "#/search/3" }).getAttribute("href")).toBe("#/search/3");
    expect(h("img", { src: "/api/image?url=x" }).getAttribute("src")).toBe("/api/image?url=x");
  });

  test("refuses inline styles (the CSP would block them)", async () => {
    const { h } = await dom();
    expect(() => h("div", { style: "color: red" })).toThrow("no inline styles");
  });

  test("classes, listeners and properties", async () => {
    const { h } = await dom();
    let clicks = 0;
    const b = h(
      "button",
      { class: ["a", false, "b"], onclick: () => clicks++, disabled: true },
      "x",
    );
    expect(b.className).toBe("a b");
    expect(b.disabled).toBe(true);
    b.click();
    const input = h("input", { type: "checkbox", checked: true, value: "v" });
    expect(input.checked).toBe(true);
    expect(input.value).toBe("v");
  });

  test("external links open in a new tab without opener or referrer", async () => {
    const { extLink } = await dom();
    const a = extLink("https://www.facebook.com/marketplace/item/1", "Open");
    expect(a.target).toBe("_blank");
    expect(a.rel).toBe("noopener noreferrer");
  });
});

describe("safeUrl and the image proxy", () => {
  test("only http(s), same-origin paths and #routes", async () => {
    const { safeUrl } = await dom();
    expect(safeUrl("http://a.example/x")).toBe("http://a.example/x");
    expect(safeUrl("ftp://a.example/x")).toBeNull();
    expect(safeUrl("vbscript:x")).toBeNull();
    expect(safeUrl("")).toBeNull();
    expect(safeUrl(42)).toBeNull();
  });

  test("marketplace photos load through /api/image, never directly", async () => {
    const { proxied } = await dom();
    expect(proxied("https://images.craigslist.org/a.jpg")).toBe(
      `/api/image?url=${encodeURIComponent("https://images.craigslist.org/a.jpg")}`,
    );
    expect(proxied("javascript:x")).toBeNull();
    expect(proxied(null)).toBeNull();
  });
});

describe("dialogs and toasts", () => {
  test("ask() resolves the values on submit", async () => {
    const { ask } = await dom();
    const p = ask({
      title: "Too much?",
      fields: [
        { name: "target", label: "Target", type: "number", value: "250" },
        { name: "clear", label: "Clear", type: "checkbox" },
        {
          name: "reasons",
          label: "Reasons",
          type: "checkboxes",
          options: [
            { value: "a", label: "A" },
            { value: "b", label: "B" },
          ],
          value: ["b"],
        },
      ],
    });
    const form = await until(() => document.querySelector<HTMLFormElement>(".modal"));
    must(form.querySelector<HTMLInputElement>("input[name=target]")).value = "199";
    form.requestSubmit();
    expect(await p).toEqual({ target: "199", clear: false, reasons: ["b"] });
    expect(document.querySelector(".modal")).toBeNull();
  });

  test("Escape and Cancel resolve null; nothing is applied", async () => {
    const { ask, confirmBox } = await dom();
    const p = ask({ title: "x", fields: [{ name: "a", label: "A" }] });
    await until(() => document.querySelector(".modal"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(await p).toBeNull();
    const c = confirmBox("Delete?", "Delete", true);
    const cancel = await until(() =>
      [...document.querySelectorAll<HTMLButtonElement>(".modal button")].find(
        (b) => b.textContent === "Cancel",
      ),
    );
    cancel.click();
    expect(await c).toBe(false);
  });

  test("fields shown only when another is set", async () => {
    const { ask } = await dom();
    const p = ask({
      title: "Why?",
      fields: [
        {
          name: "reasons",
          label: "R",
          type: "checkboxes",
          options: [{ value: "too_expensive", label: "Too expensive" }],
        },
        {
          name: "target",
          label: "Target",
          type: "number",
          showIf: { field: "reasons", value: "too_expensive" },
        },
      ],
    });
    const form = await until(() => document.querySelector<HTMLFormElement>(".modal"));
    const target = must(must(form.querySelector("input[name=target]")).closest("label"));
    expect(target.hidden).toBe(true);
    const box = must(form.querySelector<HTMLInputElement>("input[value=too_expensive]"));
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    expect(target.hidden).toBe(false);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await p;
  });

  test("a toast can carry an action, like Undo", async () => {
    const { toast } = await dom();
    let undone = false;
    const t = toast("Hidden in this search.", {
      action: {
        label: "Undo",
        run: () => {
          undone = true;
        },
      },
    });
    expect(t.textContent).toContain("Hidden in this search.");
    must([...t.querySelectorAll("button")].find((b) => b.textContent === "Undo")).click();
    expect(undone).toBe(true);
    expect(t.isConnected).toBe(false);
  });
});
