import { describe, expect, it } from "vitest";

import type { FeedLike, RawArticle } from "../base";
import { CaschysBlogAggregator } from "./caschys_blog";

function aggregatorFor(): CaschysBlogAggregator {
  const feed: FeedLike = { identifier: "https://stadt-bremerhaven.de/feed/", dailyLimit: 20 };
  return new CaschysBlogAggregator(feed);
}

function article(): RawArticle {
  return {
    name: "LibreELEC 13.0 BETA1",
    identifier: "https://stadt-bremerhaven.de/libreelec-13-0-beta1/",
    raw_content: "",
    content: "",
    date: new Date(),
  };
}

describe("CaschysBlogAggregator extraction", () => {
  // Markup as served by the live site (2026-11): the bookmark toolbar sits
  // inside `.entry-inner`, right after the last paragraph.
  it("drops the site's bookmark toolbar and its 'Lesezeichen' link", async () => {
    const html = `
      <html><body>
        <div class="entry-inner">
          <p>Raspberry-Pi-Nutzer haben laut Beipackzettel nichts zu beachten.</p>
          <div class="cb-bookmark-container"><button class="cb-bookmark-btn" data-id="1361184"><span class="cb-star">☆</span> <span class="cb-label">Merken</span></button><button class="cb-copy-link-btn" data-url="https://stadt-bremerhaven.de/libreelec-13-0-beta1/"><span class="cb-copy-icon">🔗</span> <span class="cb-copy-label">Link kopieren</span></button><a href="https://stadt-bremerhaven.de/deine-lesezeichen/" class="cb-bookmark-link" style="display:none;">📋 Lesezeichen</a></div>
          <p class="aawp-disclaimer"><em>Hinweis: Dieser Artikel enthält Affiliate-Links.</em></p>
        </div>
      </body></html>
    `;

    const extracted = await aggregatorFor().extractContent(html, article());

    expect(extracted).toContain("Raspberry-Pi-Nutzer");
    expect(extracted).not.toContain("Lesezeichen");
    expect(extracted).not.toContain("deine-lesezeichen");
    expect(extracted).not.toContain("Merken");
    expect(extracted).not.toContain("Link kopieren");
  });

  // Markup as served by the live site (2026-12): teaser cards for other posts
  // sit inside `.entry-inner`, between the last paragraph and the toolbar.
  it("drops internal teaser cards but keeps ordinary internal links", async () => {
    const html = `
      <html><body>
        <div class="entry-inner">
          <p>Mehr zu <a href="https://stadt-bremerhaven.de/thaw/">Thaw</a> gibt es hier.</p>
          <a href="https://stadt-bremerhaven.de/capybar/" class="cb-internal-link-card">
            <div class="cb-internal-link-img" style="background-image: url('https://stadt-bremerhaven.de/a.webp');"></div>
            <div class="cb-internal-link-content">
              <span class="cb-internal-link-title">CapyBar: Kostenloser Menüleisten-Manager</span>
              <span class="cb-internal-link-excerpt">Mit CapyBar gibt es einen weiteren...</span>
              <span class="cb-internal-link-meta">Jetzt lesen &rarr;</span>
            </div>
          </a>
          <a href="https://stadt-bremerhaven.de/finder/" class="cb-internal-link-card">
            <div class="cb-internal-link-content">
              <span class="cb-internal-link-title">macOS: Zuletzt verwendete Ordner</span>
              <span class="cb-internal-link-meta">Jetzt lesen &rarr;</span>
            </div>
          </a>
        </div>
      </body></html>
    `;

    const extracted = await aggregatorFor().extractContent(html, article());

    expect(extracted).toContain('href="https://stadt-bremerhaven.de/thaw/"');
    expect(extracted).not.toContain("CapyBar");
    expect(extracted).not.toContain("Zuletzt verwendete Ordner");
    expect(extracted).not.toContain("Jetzt lesen");
  });

  // Markup as served by the live site (2027-01): the related-posts box sits in
  // the middle of the article, so the paragraphs on both sides have to survive.
  it("drops the 'Mehr zu' topic box from the middle of an article", async () => {
    const html = `
      <html><body>
        <div class="entry-inner">
          <p>Die Abschaltung ist für 2027.02 vorgesehen.</p>
          <style>.cb-topic-box { margin: 26px 0; }</style>
          <div class="cb-topic-box">
            <div class="cb-topic-box__head">
              <h3 class="cb-topic-box__title">Mehr zu Home Assistant</h3>
              <a class="cb-topic-box__all" href="https://stadt-bremerhaven.de/home-assistant/">Alle Home Assistant-Artikel →</a>
            </div>
            <div class="cb-cards">
              <a class="cb-card" href="https://stadt-bremerhaven.de/openwallbox/">
                <div class="cb-card__thumb"><img src="https://stadt-bremerhaven.de/wallboxes-150x150.webp" class="cb-card__img" alt="OpenWallbox" /></div>
                <div class="cb-card__body">
                  <span class="cb-card__cat">Mobility</span>
                  <span class="cb-card__title">OpenWallbox: Elli-Wallbox lokal einbinden</span>
                  <span class="cb-card__meta">1. Jan. 2027</span>
                </div>
              </a>
            </div>
          </div>
          <p>Abgespeckt wird ebenfalls.</p>
        </div>
      </body></html>
    `;

    const extracted = await aggregatorFor().extractContent(html, article());

    expect(extracted).toContain("2027.02 vorgesehen");
    expect(extracted).toContain("Abgespeckt wird ebenfalls");
    expect(extracted).not.toContain("Mehr zu Home Assistant");
    expect(extracted).not.toContain("Alle Home Assistant-Artikel");
    expect(extracted).not.toContain("OpenWallbox");
    expect(extracted).not.toContain("<img");
  });

  // Markup as served by the live site (2026-12): WordPress's caption under the
  // lead image repeats its alt text word for word.
  it("drops a caption that only repeats the image's alt text", async () => {
    const html = `
      <html><body>
        <div class="entry-inner">
          <div id="attachment_1028227" style="width: 730px" class="wp-caption alignnone"><a href="https://stadt-bremerhaven.de/wp-content/uploads/2021/01/OpenAI-Logo.jpg"><img aria-describedby="caption-attachment-1028227" src="https://stadt-bremerhaven.de/wp-content/uploads/2021/01/OpenAI-Logo-720x405.jpg" alt="OpenAI - Logo des Unternehmens" width="720" height="405" /></a><p id="caption-attachment-1028227" class="wp-caption-text">OpenAI - Logo des Unternehmens</p></div>
          <p>OpenAI plant eigene Hardware.</p>
          <div class="wp-caption"><img src="https://stadt-bremerhaven.de/b.jpg" alt="Mockup" /><p class="wp-caption-text">Bild: Jukan auf X</p></div>
        </div>
      </body></html>
    `;

    const aggregator = aggregatorFor();
    const extracted = await aggregator.processContent(
      await aggregator.extractContent(html, article()),
      article(),
    );

    expect(extracted).toContain("OpenAI-Logo-720x405.jpg");
    expect(extracted).not.toContain('caption-attachment-1028227" class');
    expect(extracted).not.toContain(">OpenAI - Logo des Unternehmens</p>");
    expect(extracted).toContain("OpenAI plant eigene Hardware.");
    expect(extracted).toContain("Bild: Jukan auf X");
  });
});
