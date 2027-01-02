import * as cheerio from "cheerio";
import type { Element } from "domhandler";
import { RawArticle } from "../base";
import { absolutizeUrls, trimEdgeWhitespace } from "../extract/clean";
import { defineSite } from "../define-site";
import { FullWebsiteAggregator } from "../website";

export class CaschysBlogAggregator extends defineSite(FullWebsiteAggregator, {
  key: "caschys_blog",
  siteUrl: "https://stadt-bremerhaven.de",
  content: [".entry-inner"],
  // `.cb-bookmark-container` is the site's own "Merken" / "Link kopieren" /
  // "📋 Lesezeichen" toolbar, injected at the end of `.entry-inner`. Its
  // buttons are script-driven and its bookmark-list link is `display:none`
  // on the site itself, so in a stored article it is just a stray
  // "Lesezeichen" link under the last paragraph.
  //
  // `.cb-internal-link-card` is a teaser for another post on the site: one
  // `<a>` around a title, an excerpt and "Jetzt lesen →". Those are only laid
  // out as a card by the site's CSS, so stored they run together into a
  // paragraph-long link, consecutive cards included.
  //
  // `.cb-topic-box` is the "Mehr zu <topic>" box: a heading, an "Alle
  // <topic>-Artikel" link and a grid of related posts with thumbnails. The
  // site inserts it between two paragraphs, so stored it interrupts the
  // article with other posts' titles and blown-up 150px images.
  remove: [
    ".aawp",
    ".aawp-disclaimer",
    ".cb-bookmark-container",
    ".cb-internal-link-card",
    ".cb-topic-box",
    "script",
    "style",
    "noscript",
    "svg",
  ],
  firstMatchOnly: true,
}) {
  protected override sourceTitleFrom($: cheerio.CheerioAPI): string | null {
    const title = $("h1.entry-title").first().text().trim();
    return title || null;
  }

  /**
   * Only the weekly link-dump digest is site-specific now.
   *
   * The "(Anzeige)" title test that used to live here is the base class's
   * advertising filter -- generalised, still gated on this feed's own
   * `skip_ads` option, and now also reading the publisher's categories, which
   * is what makes it work for feeds that label there instead of in the title.
   * Leaving a copy behind would mean two vocabularies to keep agreed.
   */
  override async filterArticles(
    articles: RawArticle[],
    clock: () => Date = () => new Date(),
  ): Promise<RawArticle[]> {
    const filtered = await super.filterArticles(articles, clock);
    return filtered.filter((article) => !(article.name || "").includes("Immer wieder sonntags KW"));
  }

  override processContent(html: string, article: RawArticle): Promise<string> {
    const $ = cheerio.load(html);
    const baseUrl = article.identifier;

    // Filter iframes (only allow YouTube and Twitter/X)
    $("iframe").each((_, iframe) => {
      const $iframe = $(iframe);
      const src = $iframe.attr("src") || "";
      if (!src) {
        $iframe.remove();
        return;
      }

      const isYoutube = src.includes("youtube.com") || src.includes("youtu.be");
      const isTwitter = src.includes("twitter.com") || src.includes("x.com");

      if (!isYoutube && !isTwitter) {
        $iframe.remove();
      }
    });

    // WordPress fills an image's caption from its alt text, so most captions
    // here only repeat what the picture shows ("OpenAI - Logo des
    // Unternehmens"). Drop those; a caption that says something else (a
    // credit, an explanation) stays.
    $(".wp-caption").each((_, figure) => {
      const $figure = $(figure);
      const alt = normalizeCaption($figure.find("img").first().attr("alt") || "");
      if (!alt) return;
      $figure.find(".wp-caption-text").each((_, caption) => {
        if (normalizeCaption($(caption).text()) === alt) {
          $(caption).remove();
        }
      });
    });

    // Resolve relative image and link URLs
    absolutizeUrls($, baseUrl);

    // Remove first image if we have a header image (avoid duplication)
    if (article.header_data) {
      let $container = ($("body").length > 0 ? $("body") : $("html")) as cheerio.Cheerio<Element>;
      const topLevelTags = $container.children().toArray();
      if (topLevelTags.length === 1) {
        $container = $(topLevelTags[0]);
      }

      const containerNodes = $container.contents().toArray();
      for (const element of containerNodes) {
        if (element.type === "text") {
          const text = (element as unknown as { data?: string }).data || "";
          if (text.trim()) {
            break;
          }
          continue;
        }

        if (element.type !== "tag") {
          continue;
        }

        const tagName = element.tagName.toLowerCase();

        if (tagName === "img") {
          $(element).remove();
          break;
        }

        if (tagName === "p") {
          let foundImage = false;
          const pChildren = $(element).contents().toArray();
          for (const pChild of pChildren) {
            if (pChild.type === "text") {
              const pText = (pChild as unknown as { data?: string }).data || "";
              if (pText.trim()) {
                break;
              }
              continue;
            }

            if (pChild.type !== "tag") {
              continue;
            }

            const pChildTag = pChild.tagName.toLowerCase();

            if (pChildTag === "img") {
              $(pChild).remove();
              foundImage = true;
              break;
            }

            if (pChildTag === "a") {
              const hasImg = $(pChild).children("img").length > 0;
              if (hasImg) {
                $(pChild).remove();
                foundImage = true;
                break;
              }
            }

            if (pChildTag === "br") {
              continue;
            }

            break;
          }

          if (foundImage) {
            // Clean up leading <br> and leading whitespace from the paragraph after image removal
            while (true) {
              const remaining = $(element).contents().toArray();
              if (remaining.length === 0) break;
              const firstChild = remaining[0];
              if (firstChild.type === "tag" && firstChild.tagName.toLowerCase() === "br") {
                $(firstChild).remove();
              } else if (firstChild.type === "text") {
                const nodeData = (firstChild as unknown as { data?: string }).data || "";
                if (!nodeData.trim()) {
                  $(firstChild).remove();
                } else {
                  $(firstChild).replaceWith(nodeData.replace(/^\s+/, ""));
                  break;
                }
              } else {
                break;
              }
            }
            break;
          }
        }

        break;
      }
    }

    // Clean up leading and trailing whitespace in all paragraphs
    trimEdgeWhitespace($, "p");

    return super.processContent($.html(), article);
  }
}

function normalizeCaption(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}
