import * as cheerio from "cheerio";
import type { Element } from "domhandler";

/**
 * Extract content from Tagesschau article using textabsatz paragraphs.
 *
 * Ported from old/core/aggregators/tagesschau/content_extraction.py. `trenner`
 * is that legacy heading class, kept for backward compatibility; current
 * tagesschau.de/sportschau.de pages mark section headings `meldung__subhead`
 * instead. Classless `<h2>`s ("Mehr zum Thema", "Top-Themen") are navigation
 * and intentionally excluded.
 */
export function extractTagesschauContent(html: string): string {
  const $ = cheerio.load(html);
  if (isBr24Page($)) {
    return extractBr24Content($);
  }
  const $root = cheerio.load('<div data-sanitized-class="article-content"></div>');
  const $contentDiv = $root("div");
  const headingClasses = ["trenner", "meldung__subhead"];

  // Find all paragraphs and headings
  $("p, h2").each((_, el) => {
    if (shouldSkipElement($, el)) {
      return;
    }

    const tagName = el.tagName ? el.tagName.toLowerCase() : "";
    const classAttr = $(el).attr("class") || "";
    const classes = classAttr.split(/\s+/).filter(Boolean);

    if (tagName === "p" && classes.some((c) => c.includes("textabsatz"))) {
      const innerHtml = $(el).html() || "";
      const $pNew = $root("<p></p>");
      $pNew.html(innerHtml);
      $contentDiv.append($pNew);
    } else if (
      tagName === "h2" &&
      classes.some((c) => headingClasses.some((hc) => c.includes(hc)))
    ) {
      const text = $(el).text().trim();
      const $h2New = $root("<h2></h2>");
      $h2New.text(text);
      $contentDiv.append($h2New);
    }
  });

  return $root.html($contentDiv) || "";
}

function shouldSkipElement($: cheerio.CheerioAPI, el: Element): boolean {
  const skipClasses = ["teaser", "bigfive", "accordion", "related"];
  const $parents = $(el).parents();

  for (let i = 0; i < $parents.length; i++) {
    const parentClass = $($parents[i]).attr("class");
    if (parentClass) {
      const classes = parentClass.split(/\s+/).filter(Boolean);
      for (const c of classes) {
        for (const sc of skipClasses) {
          if (c.includes(sc)) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

/**
 * Tagesschau's feed lists regional stories that live on a partner broadcaster's
 * site, and the `tagesschau.de` link answers with a redirect there -- e.g.
 * `/inland/oktoberfest-unfall-104.html` lands on a `br.de/nachrichten/...`
 * page. Such a page has no `textabsatz` paragraph at all, so the Tagesschau
 * extraction came back empty and the generic fallback took over, which on a
 * BR24 page picks up the hero image's "Bild" label, its caption, the
 * "Bildrechte" credit and the "Schlagwörter" tag list instead of the article.
 *
 * BR24 is a Next.js app whose class names are CSS-module hashes, and it has
 * shipped them in two spellings: `RichText-module-scss-module__ZDJi6a__richText`
 * and, since late 2026, the bare `ZDJi6a_richText` (a hash starting with a
 * digit gets a leading `_`: `_3A8Kya_article`). Matching on the module name
 * broke the moment the second build dropped it -- detection failed, and every
 * redirected story went back to the uncleaned generic fallback. So everything
 * here matches on the *local* class name alone, which both spellings end in
 * as `_<name>`, never on a hash or a module name, and anchors the rest on page
 * structure.
 */
function localClass(name: string): string {
  return `[class*="_${name}"]`;
}

const BR24_RICH_TEXT = localClass("richText");
/** The article's own headline. Related-article teasers use an `h3`. */
const BR24_HEADLINE = `h2.heading1${localClass("title")}`;

/** Rich-text modules outside the footer (related-articles rail, tag list). */
function br24RichText($: cheerio.CheerioAPI) {
  return $(BR24_RICH_TEXT).filter((_, el) => $(el).closest("footer").length === 0);
}

export function isBr24Page($: cheerio.CheerioAPI): boolean {
  const siteName = $('meta[property="og:site_name"]').attr("content")?.trim();
  return siteName === "BR24" || br24RichText($).length > 0;
}

/** The article's own headline, or `""` when there is none outside the footer. */
export function br24Headline($: cheerio.CheerioAPI): string {
  return br24HeadlineElement($).text().trim();
}

function br24HeadlineElement($: cheerio.CheerioAPI) {
  return $(BR24_HEADLINE)
    .filter((_, el) => $(el).closest("footer").length === 0)
    .first();
}

/** Cross-links BR24 drops into the body as one-item lists ("Zum Artikel: ..."). */
const BR24_CROSS_LINK =
  /^(Direkt zum aktuellen Artikel|Zum Artikel|Zum Video|Zum Audio|Zum Liveticker)\b/i;

/** Site-wide promotions appended to every article as ordinary rich text. */
const BR24_BOILERPLATE = [
  /Europäische Perspektive bei BR24/i,
  /BR24 Newsletter/i,
  /BR24 ist auch auf/i,
];

function extractBr24Content($: cheerio.CheerioAPI): string {
  const $root = cheerio.load('<div data-sanitized-class="article-content"></div>');
  const $contentDiv = $root("div");

  // The standfirst is the paragraph right after the headline.
  const teaser = br24HeadlineElement($).next("p").text().trim();
  if (teaser) {
    $contentDiv.append($root("<p></p>").text(teaser));
  }

  br24RichText($).each((_, richText) => {
    const $blocks = $(richText).children();
    // A rich-text module holding nothing but a heading is the label of the
    // video/audio module that follows it ("Video: ..."), which is not carried
    // over -- keeping the label would leave a heading over nothing.
    if ($blocks.length > 0 && $blocks.toArray().every((el) => /^h[2-6]$/i.test(el.tagName))) {
      return;
    }

    $blocks.each((_, block) => {
      const $block = $(block);
      const tag = block.tagName.toLowerCase();
      const text = $block.text().trim();
      if (!text) return;
      if (BR24_BOILERPLATE.some((re) => re.test(text))) return;

      if (tag === "ul" || tag === "ol") {
        const items = $block.children("li").toArray();
        if (items.length > 0 && items.every((li) => BR24_CROSS_LINK.test($(li).text().trim()))) {
          return;
        }
      }

      if (/^h[2-6]$/.test(tag)) {
        $contentDiv.append($root(`<${tag}></${tag}>`).text(text));
      } else if (["p", "ul", "ol", "blockquote"].includes(tag)) {
        $contentDiv.append($root(`<${tag}></${tag}>`).html($block.html() || ""));
      }
    });
  });

  return $root.html($contentDiv) || "";
}
