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
});
