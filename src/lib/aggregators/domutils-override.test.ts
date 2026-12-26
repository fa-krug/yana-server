import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";

/**
 * cheerio 1.2.0 asks for domutils 3, whose helpers go quadratic or overflow the
 * stack on deeply nested input (GHSA-42h4-gpjh-8xhf and siblings). package.json
 * redirects it to packages/domutils-compat. Losing that override, or the
 * re-exports it adds, is invisible to `tsc`, so both are driven through cheerio.
 */
describe("the domutils override", () => {
  it("keeps cheerio's selector engine working", () => {
    const $ = cheerio.load("<div><p>a <b>b</b></p><p class='z'>c</p></div>");

    expect($("div:has(b) > p:not(.z)").text()).toBe("a b");
    expect($("p:last").text()).toBe("c");
    expect($("b").closest("div").length).toBe(1);
  });

  it("reads the text of deeply nested markup without overflowing the stack", () => {
    const depth = 20_000;
    const $ = cheerio.load("<div>".repeat(depth) + "x" + "</div>".repeat(depth));

    expect($("body").text()).toBe("x");
  });
});
