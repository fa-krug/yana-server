/**
 * Reddit aggregator implementation.
 *
 * Ported from old/core/aggregators/reddit/aggregator.py.
 */

import * as cheerio from "cheerio";
import { BaseAggregator, FeedLike, RawArticle } from "../../base";
import { splitTrailingComments } from "../../comments/section";
import { mapWithConcurrency } from "../../concurrency";
import { AggregatorError, ArticleSkipError } from "../../errors";
import { fetchTextThrottled } from "../../http/throttled-fetch";
import { getHeaderImageRef } from "../../header/context";
import { buildHeaderHtml, formatArticleContent, isTwitterUrl } from "../../extract/format";
import { localizeThumbnail } from "../../embeds/youtube";
import { youtubeIdFrom } from "../../embeds/youtube-url";
import { storeImageRefFromUrl } from "../../images/store";

import { getRedditAccessToken, getRedditUserSettings } from "./auth";
import { fetchPostComments } from "./comments";
import { buildPostContent, CrosspostAttribution } from "./content";
import { extractHeaderImageUrl, extractThumbnailUrl } from "./images";
import { safeLinkHtml } from "./markdown";
import { fetchRedditPost } from "./posts";
import { buildVideoHeaderHtml, extractRedditVideo } from "./video";
import { RedditListing, RedditPostData, RedditPostDataDict, RedditPostRaw } from "./types";
import {
  extractPostInfoFromUrl,
  fetchSubredditInfo,
  normalizeSubreddit,
  validateSubreddit,
} from "./urls";

/** The shape `fetchSourceData` produces and `parseToRawArticles` consumes. */
interface RedditSourceData {
  posts: Array<{ data: RedditPostData }>;
  subreddit: string;
}

export class RedditAggregator extends BaseAggregator {
  // The real per-post header (video, YouTube-thumbnail facade, stored header
  // image) is built by processContent() below, from either finalizeArticles()'s
  // _reddit_* fields or fetchArticleContent()'s stashed instance state on
  // reload -- never from BaseAggregator.extractHeaderElement()'s generic
  // og:image scrape, which would resolve to the *subreddit's* icon for a bare
  // post permalink (RedditPostStrategy in header/strategies.ts) -- wrong in
  // both cases, and exactly the bug this suppression prevents on reload.
  static suppressesHeaderExtraction = true;

  // Populated by fetchArticleContent() (the reload path only -- a normal
  // aggregation run gets the same information from parseToRawArticles()
  // instead) so that processContent() can rebuild the real header/video/
  // YouTube-thumbnail facade below without finalizeArticles() ever running.
  // `undefined` means "fetchArticleContent() has not run on this instance",
  // distinct from `null` ("ran, found nothing") -- see processContent().
  private _lastReloadedHeaderImageUrl?: string | null;
  private _lastReloadedVideoUrl?: string | null;
  private _lastReloadedVideoInfo?: { hlsUrl?: string; fallbackUrl?: string } | null;
  // The comment section fetchArticleContent() concatenated onto the body it
  // returned, kept so processContent() can separate the two again and mark the
  // section the way the aggregation path does -- see splitTrailingComments()
  // in ../../comments/section for why the split has to happen here rather than
  // one stage earlier.
  private _lastReloadedCommentsHtml?: string | null;

  constructor(feed: FeedLike) {
    super(feed);
  }

  override getSourceUrl(): string {
    if (this.identifier) {
      const subreddit = normalizeSubreddit(this.identifier);
      return `https://www.reddit.com/r/${subreddit}`;
    }
    return "https://www.reddit.com";
  }

  override async logoImageUrl(): Promise<string | null> {
    const subreddit = normalizeSubreddit(this.identifier);
    if (!subreddit) return null;
    try {
      const settings = getRedditUserSettings(this.feed.options);
      const accessToken = await getRedditAccessToken(
        settings.reddit_client_id,
        settings.reddit_client_secret,
        settings.reddit_user_agent,
      );
      const info = await fetchSubredditInfo(subreddit, this.feed.userId, accessToken);
      return info.iconUrl;
    } catch {
      return null;
    }
  }

  override validate(): void {
    super.validate();
    const subreddit = normalizeSubreddit(this.identifier);
    if (!subreddit) {
      throw new Error(`Could not extract subreddit from identifier: ${this.identifier}`);
    }
    const validation = validateSubreddit(subreddit);
    if (!validation.valid) {
      throw new Error(validation.error || "Invalid subreddit");
    }
  }

  async fetchSourceData(limit?: number): Promise<RedditSourceData> {
    const subreddit = normalizeSubreddit(this.identifier);
    if (!subreddit) {
      throw new Error(`Could not extract subreddit from identifier: ${this.identifier}`);
    }

    const settings = getRedditUserSettings(this.feed.options);
    const accessToken = await getRedditAccessToken(
      settings.reddit_client_id,
      settings.reddit_client_secret,
      settings.reddit_user_agent,
    );

    const sort = (this.feed.options?.subreddit_sort as string) || "top";
    // `??`, not `||`: an explicit `limit` of `0` means zero, not "no limit
    // given" -- see the `parseToRawArticles()` contract on `BaseAggregator`.
    const fetchLimit = Math.min((limit ?? 25) * 3, 100);

    // `t` is the window "top" ranks over; the other sorts have none. A day is
    // what makes it "the best of what is current" rather than of all time.
    const query = `limit=${fetchLimit}${sort === "top" ? "&t=day" : ""}`;

    const url = accessToken
      ? `https://oauth.reddit.com/r/${subreddit}/${sort}?${query}`
      : `https://www.reddit.com/r/${subreddit}/${sort}.json?${query}`;

    const headers: Record<string, string> = {
      "User-Agent": settings.reddit_user_agent || "Yana/1.0",
    };
    if (accessToken) {
      headers["Authorization"] = `Bearer ${accessToken}`;
    }

    const res = await fetchTextThrottled(url, { headers });
    if (!res) {
      throw new AggregatorError("Failed to connect to Reddit.");
    }

    if (res.status === 401) {
      throw new AggregatorError("Reddit authentication failed. Please check your API credentials.");
    }
    if (res.status === 403) {
      throw new AggregatorError(`Subreddit 'r/${subreddit}' is private or banned.`);
    }
    if (res.status === 404) {
      throw new AggregatorError(`Subreddit 'r/${subreddit}' does not exist.`);
    }
    if (res.status === 429) {
      throw new AggregatorError("Reddit rate limit exceeded.");
    }
    if (!res.ok) {
      throw new AggregatorError(`Reddit request failed with status ${res.status}.`);
    }

    let data: RedditListing<"t3", RedditPostRaw> | null;
    try {
      data = JSON.parse(res.body) as RedditListing<"t3", RedditPostRaw> | null;
    } catch {
      // Reddit's edge serves HTML block pages with a 200 -- the same fact
      // `openaiCompatibleChatProbe()`'s Reddit sibling records. A parse
      // failure here is that, not a bug.
      throw new AggregatorError("Reddit returned an unexpected response.");
    }
    const children = data?.data?.children || [];
    const posts = children
      .filter((child) => child.kind === "t3" && child.data)
      .map((child) => ({ data: new RedditPostData(child.data) }));

    return { posts: this._qualifyingPosts(posts), subreddit };
  }

  /**
   * The posts this feed's own rules let through, in the listing's order.
   *
   * **This runs on the listing, before `parseToRawArticles()` slices it to the
   * run's limit, and that order is the point.** It used to live in
   * `filterArticles()`, which runs after the slice: the 3x over-fetch above
   * existed to leave spares for the posts these rules drop, and the slice threw
   * the spares away first. A feed whose first few posts were too new or too
   * quiet stored nothing, run after run, on a green job.
   *
   * Each rule reads the original post for a crosspost, because that is the one
   * `parseToRawArticles()` stores. `maxArticleAgeDays` is applied again by
   * `BaseAggregator.filterArticles()`; it is here as well so that an old pinned
   * post cannot hold one of the run's places permanently.
   */
  private _qualifyingPosts(
    posts: Array<{ data: RedditPostData }>,
  ): Array<{ data: RedditPostData }> {
    const minComments = (this.feed.options?.min_comments as number) ?? 10;
    const minAgeHours = (this.feed.options?.min_age_hours as number) ?? 3;
    const dropped = { tooNew: 0, tooOld: 0, tooFewComments: 0, autoModerator: 0 };

    const kept = posts.filter(({ data }) => {
      const post = this._getOriginalPostData(data);
      const ageHours = (Date.now() / 1000 - post.created_utc) / 3600;

      if (post.author === "AutoModerator") {
        dropped.autoModerator++;
      } else if (minAgeHours > 0 && ageHours < minAgeHours) {
        dropped.tooNew++;
      } else if (this.maxArticleAgeDays > 0 && ageHours > this.maxArticleAgeDays * 24) {
        dropped.tooOld++;
      } else if (post.num_comments < minComments) {
        dropped.tooFewComments++;
      } else {
        return true;
      }
      return false;
    });

    this.onLog?.(
      `${kept.length} of ${posts.length} listed posts qualify (dropped: ` +
        `${dropped.tooNew} newer than ${minAgeHours}h, ` +
        `${dropped.tooFewComments} with fewer than ${minComments} comments, ` +
        `${dropped.tooOld} older than ${this.maxArticleAgeDays}d, ` +
        `${dropped.autoModerator} by AutoModerator)`,
    );
    return kept;
  }

  async parseToRawArticles(sourceData: unknown, limit: number): Promise<RawArticle[]> {
    const data = sourceData as RedditSourceData | null | undefined;
    // Sliced by the paced `limit` `aggregate()` computed, never by however
    // many posts `fetchSourceData()` happened to fetch -- see the contract on
    // `BaseAggregator.parseToRawArticles()`.
    const posts: Array<{ data: RedditPostData }> = (data?.posts || []).slice(0, limit);
    const subreddit: string = data?.subreddit || "";
    const articles: RawArticle[] = [];

    for (const postWrapper of posts) {
      const originalPostData = this._getOriginalPostData(postWrapper.data);
      const isCrossPost = Boolean(
        postWrapper.data.crosspost_parent_list && postWrapper.data.crosspost_parent_list.length > 0,
      );

      const originalSubreddit =
        postWrapper.data.crosspost_parent_list &&
        postWrapper.data.crosspost_parent_list[0]?.subreddit
          ? postWrapper.data.crosspost_parent_list[0].subreddit
          : subreddit;

      const decodedPermalink = originalPostData.permalink.replace(/&amp;/g, "&");
      const permalink = `https://reddit.com${decodedPermalink}`;

      // Everything above resolves to the *original* post -- title, date,
      // author, permalink, media and (in `enrichArticles()`) comments all come
      // from the subreddit the post was first submitted to, so the finished
      // article would otherwise carry nothing that says it arrived here as a
      // crosspost. This reads the parent entry directly rather than reusing
      // `originalSubreddit` above, whose fallback to the feed's own subreddit
      // is right for the comments fetch and wrong for the notice: naming the
      // subreddit the reader is already looking at says nothing.
      const crosspost: CrosspostAttribution | null = isCrossPost
        ? { originalSubreddit: postWrapper.data.crosspost_parent_list?.[0]?.subreddit || "" }
        : null;

      const headerImageUrl = await extractHeaderImageUrl(originalPostData);
      const thumbnailUrl = extractThumbnailUrl(originalPostData);
      const articleThumbnailUrl = headerImageUrl || thumbnailUrl;

      let videoUrl: string | null = null;
      if (originalPostData.url) {
        const urlLower = originalPostData.url.toLowerCase();
        if (
          urlLower.includes("v.redd.it") ||
          urlLower.includes("youtube.com") ||
          urlLower.includes("youtu.be")
        ) {
          videoUrl = originalPostData.url;
        }
      }

      const postDate = new Date(originalPostData.created_utc * 1000);
      const redditVideo = extractRedditVideo(originalPostData);

      const article: RawArticle = {
        name: originalPostData.title,
        identifier: permalink,
        raw_content: "",
        content: "",
        date: postDate,
        author: originalPostData.author,
        icon: articleThumbnailUrl,
        _reddit_post_data: originalPostData.toDict(),
        _reddit_subreddit: originalSubreddit,
        _reddit_crosspost: crosspost,
        _reddit_num_comments: originalPostData.num_comments,
        _reddit_header_image_url: headerImageUrl,
        _reddit_video_url: videoUrl,
        _reddit_video_info: redditVideo,
      };

      articles.push(article);
    }

    return articles;
  }

  private _getOriginalPostData(postData: RedditPostData): RedditPostData {
    if (postData.crosspost_parent_list && postData.crosspost_parent_list.length > 0) {
      return new RedditPostData(postData.crosspost_parent_list[0]);
    }
    return postData;
  }

  override async enrichArticles(articles: RawArticle[]): Promise<RawArticle[]> {
    const commentLimit = (this.feed.options?.comment_limit as number) ?? 10;
    const settings = getRedditUserSettings(this.feed.options);
    const accessToken = await getRedditAccessToken(
      settings.reddit_client_id,
      settings.reddit_client_secret,
      settings.reddit_user_agent,
    );

    const results = await mapWithConcurrency(
      articles,
      this.concurrency,
      async (article): Promise<RawArticle | null> => {
        try {
          const postDataDict = (article._reddit_post_data as RedditPostDataDict) || {};
          const postData = new RedditPostData(postDataDict);
          const subreddit = (article._reddit_subreddit as string) || "";
          const crosspost = (article._reddit_crosspost as CrosspostAttribution | null) ?? null;

          const comments = await fetchPostComments(
            subreddit,
            postData.id,
            commentLimit,
            this.feed.userId,
            accessToken,
          );

          const labels = await this.chromeLabels();
          const postContent = await buildPostContent(
            postData,
            commentLimit,
            subreddit,
            labels,
            this.feed.userId,
            crosspost,
            comments,
          );

          // The comment section is kept off `article.content` -- it rides
          // along on `_reddit_comments_html` and is stitched back in by
          // `processContent()` via `formatArticleContent()`'s own
          // `commentsContent` parameter, which is what lets
          // `articleContentHash()` cut it back out. Concatenating it here, as
          // this used to, put the comments back inside the block-source html
          // with no marker to find them by.
          article.raw_content = postContent.body + (postContent.comments ?? "");
          article.content = postContent.body;
          article._reddit_comments_html = postContent.comments;
        } catch (err) {
          if (err instanceof ArticleSkipError) {
            return null; // drop this article; it's private/removed, not empty-with-comments
          }
          // A transient failure here (a comment-fetch hiccup, a
          // buildPostContent() error) used to be caught and turned into an
          // article with `raw_content = ""; content = ""` -- which was still
          // returned and stored. `articleContentHash({content: ""})` is
          // stable, so the next run computed the same hash, skipped the row,
          // and the empty article was never repaired: a permanent, silent
          // data loss out of what should have been a one-cycle retry.
          // Dropping it instead, exactly like an `ArticleSkipError`, costs
          // only a cycle's delay -- no row write means no fingerprint either,
          // so the next run tries again while the entry is still in the
          // feed's window.
          const detail = err instanceof Error ? err.message : String(err);
          this.onLog?.(`skipping "${article.name}": failed to build post content (${detail})`);
          return null;
        }

        return article;
      },
    );

    return results.filter((a): a is RawArticle => a !== null);
  }

  override async finalizeArticles(articles: RawArticle[]): Promise<RawArticle[]> {
    // AI post-processing used to run here first. It works on the block tree
    // now, which only exists downstream in the job handler -- see
    // `BaseAggregator.finalizeArticles()`.
    return mapWithConcurrency(articles, this.concurrency, async (article): Promise<RawArticle> => {
      const includeHeaderImage = (this.feed.options?.include_header_image as boolean) ?? true;
      // `include_header_image: false` suppresses the video header too, not just
      // the image one: both are headers, and a user who turned headers off got a
      // `<video>` anyway. Nothing is lost -- `addLinkMedia()` in `./content.ts`
      // still renders the post's own `v.redd.it` link in the body.
      const headerSourceUrl = includeHeaderImage
        ? (article._reddit_header_image_url as string | null)
        : null;
      const redditVideo = includeHeaderImage
        ? ((article._reddit_video_info as
            { hlsUrl?: string; fallbackUrl?: string } | null | undefined) ?? null)
        : null;
      const videoUrl = (article._reddit_video_url as string | null | undefined) ?? null;

      const built = await this._buildHeaderForArticle(
        article.content || "",
        article.name,
        headerSourceUrl,
        videoUrl,
        redditVideo,
      );
      article.content = built.content;
      article.header_html = built.headerHtml;

      // The comments-only-body case: a link post whose body is otherwise
      // empty (a bare v.redd.it link renders nothing) still has a comments
      // section to stitch in via processContent() below -- without this
      // clause in the guard, such a post skipped processContent() entirely
      // and silently dropped its comments.
      if (article.content || built.headerHtml || article._reddit_comments_html) {
        article.content = await this.processContent(article.content, article);
      }

      delete article._reddit_post_data;
      delete article._reddit_subreddit;
      delete article._reddit_crosspost;
      delete article._reddit_num_comments;
      delete article._reddit_header_image_url;
      delete article._reddit_video_url;
      delete article._reddit_video_info;
      delete article._reddit_comments_html;
      delete article.header_html;

      return article;
    });
  }

  /**
   * The real header-building logic: video header, YouTube-link thumbnail
   * facade, or a stored header image, plus the matching de-dup strip of that
   * same content out of the body. Shared by `finalizeArticles()` (the normal
   * aggregation path, whose inputs come from `parseToRawArticles()`) and
   * `processContent()`'s reload branch (whose inputs come from
   * `fetchArticleContent()` instead, since reload never calls
   * `finalizeArticles()` -- see `reload.ts`).
   */
  private async _buildHeaderForArticle(
    content: string,
    articleName: string,
    headerSourceUrl: string | null,
    videoUrl: string | null,
    redditVideo: { hlsUrl?: string; fallbackUrl?: string } | null,
  ): Promise<{ headerHtml: string | null; content: string }> {
    let headerHtml: string | null = null;

    if (redditVideo) {
      headerHtml = await buildVideoHeaderHtml(redditVideo, headerSourceUrl);
      if (headerHtml && content) {
        content = this._stripImageFromContent(content, headerSourceUrl || "");
      }
    } else if (headerSourceUrl) {
      const labels = await this.chromeLabels();
      const isYoutubeHeader = Boolean(youtubeIdFrom(headerSourceUrl));
      const isTwitterHeader = isTwitterUrl(headerSourceUrl);

      let renderUrl = headerSourceUrl;
      if (!(isYoutubeHeader || isTwitterHeader)) {
        renderUrl = await this._storeHeaderImage(headerSourceUrl);
      }

      let headerCaptionHtml: string | null = null;
      if (videoUrl && !isYoutubeHeader) {
        headerCaptionHtml = `<p>${safeLinkHtml(videoUrl, labels.viewVideo)}</p>`;
      }

      // A YouTube-link post's headerSourceUrl is the watch URL itself, not an
      // image -- createYoutubeEmbedHtml() renders no thumbnail at all unless
      // one is passed in, so without this every such post showed a bare
      // play button on black. Same localizeThumbnail() the YouTube aggregator
      // uses for its own embeds (src/lib/aggregators/embeds/youtube.ts).
      let youtubeThumbnailRef: string | null = null;
      if (isYoutubeHeader) {
        const youtubeVideoId = youtubeIdFrom(headerSourceUrl);
        if (youtubeVideoId) {
          youtubeThumbnailRef = (await localizeThumbnail(youtubeVideoId)) || null;
        }
      }

      headerHtml = buildHeaderHtml(
        labels,
        renderUrl,
        articleName,
        headerCaptionHtml,
        youtubeThumbnailRef,
      );

      if (headerHtml && content) {
        content = this._stripImageFromContent(content, headerSourceUrl);
        if (isYoutubeHeader) {
          content = this._stripYoutubeLinkFromContent(content, headerSourceUrl);
        }
      }
    }

    return { headerHtml, content };
  }

  protected async _storeHeaderImage(headerImageUrl: string): Promise<string> {
    if (!headerImageUrl.startsWith("http")) {
      return headerImageUrl;
    }
    try {
      const ref = await storeImageRefFromUrl(headerImageUrl, { isHeader: true });
      if (ref) return ref;
    } catch {
      // Fallback to original URL
    }
    return headerImageUrl;
  }

  protected _stripImageFromContent(content: string, imageUrl: string): string {
    if (!content || !imageUrl) return content;
    try {
      const $ = cheerio.load(content);
      const headerPath = new URL(imageUrl, "https://example.com").pathname;
      let modified = false;

      $("img").each((_, img) => {
        const src = $(img).attr("src");
        if (!src || src.startsWith("data:")) return;
        const srcPath = new URL(src, "https://example.com").pathname;
        if (srcPath === headerPath) {
          const parent = $(img).parent();
          $(img).remove();
          modified = true;

          if (
            parent.length > 0 &&
            ["p", "div", "figure"].includes(parent.prop("tagName")?.toLowerCase() || "") &&
            !parent.text().trim() &&
            parent.find("img, iframe, video, a").length === 0
          ) {
            parent.remove();
          }
        }
      });

      const body = $("body");
      return modified ? (body.length > 0 ? body.html() || "" : $.html()) : content;
    } catch {
      return content;
    }
  }

  protected _stripYoutubeLinkFromContent(content: string, youtubeUrl: string): string {
    if (!content || !youtubeUrl) return content;
    try {
      const videoId = youtubeIdFrom(youtubeUrl);
      if (!videoId) return content;

      const $ = cheerio.load(content);
      let modified = false;

      $("a").each((_, link) => {
        const href = $(link).attr("href");
        if (!href) return;
        const linkVideoId = youtubeIdFrom(href);
        if (linkVideoId === videoId) {
          const parent = $(link).parent();
          $(link).remove();
          modified = true;

          if (
            parent.length > 0 &&
            ["p", "div"].includes(parent.prop("tagName")?.toLowerCase() || "") &&
            !parent.text().trim() &&
            parent.find("img, iframe, video, a").length === 0
          ) {
            parent.remove();
          }
        }
      });

      const body = $("body");
      return modified ? (body.length > 0 ? body.html() || "" : $.html()) : content;
    } catch {
      return content;
    }
  }

  override async fetchArticleContent(url: string): Promise<string> {
    const postInfo = extractPostInfoFromUrl(url);
    const subreddit = postInfo.subreddit;
    const postId = postInfo.postId;

    if (!subreddit || !postId) {
      throw new Error(
        `Invalid Reddit URL format: ${url}. Expected format: /r/{subreddit}/comments/{postId}/...`,
      );
    }

    const settings = getRedditUserSettings(this.feed.options);
    const accessToken = await getRedditAccessToken(
      settings.reddit_client_id,
      settings.reddit_client_secret,
      settings.reddit_user_agent,
    );

    const postData = await fetchRedditPost(subreddit, postId, this.feed.userId, accessToken);
    if (!postData) {
      throw new Error(`Failed to fetch Reddit post ${postId} from r/${subreddit} via API`);
    }

    let effectiveSubreddit = subreddit;
    let crosspost: CrosspostAttribution | null = null;
    let effectivePostData = postData;

    if (postData.crosspost_parent_list && postData.crosspost_parent_list.length > 0) {
      const originalPost = postData.crosspost_parent_list[0];
      effectiveSubreddit = originalPost.subreddit || subreddit;
      effectivePostData = new RedditPostData(originalPost);
      // Same notice as the aggregation path. A normal aggregation run stores
      // the *original* post's permalink as the article identifier, so
      // reloading one of those articles re-fetches the original and lands in
      // neither this branch nor the notice: it is rebuilt only when the
      // identifier really is a crosspost's permalink.
      crosspost = { originalSubreddit: originalPost.subreddit || "" };
    }

    // The post's own title, for the same reason as the three stashes below:
    // reload has no other way to reach it, and `articles.name` may be a
    // previous AI run's output rather than source text (see `noteSourceTitle()`
    // in ../../base.ts). Read off `effectivePostData`, so a crosspost reports
    // the original post's title -- exactly what parseToRawArticles() stores.
    this.noteSourceTitle(effectivePostData.title);

    // Same derivation as parseToRawArticles() -- reload never calls
    // finalizeArticles(), so processContent() reads these back off the
    // instance instead of off the _reddit_* fields a normal aggregation run
    // would have set on the article.
    this._lastReloadedHeaderImageUrl = await extractHeaderImageUrl(effectivePostData);
    this._lastReloadedVideoUrl = null;
    if (effectivePostData.url) {
      const urlLower = effectivePostData.url.toLowerCase();
      if (
        urlLower.includes("v.redd.it") ||
        urlLower.includes("youtube.com") ||
        urlLower.includes("youtu.be")
      ) {
        this._lastReloadedVideoUrl = effectivePostData.url;
      }
    }
    this._lastReloadedVideoInfo = extractRedditVideo(effectivePostData);

    const commentLimit = 10;
    const comments = await fetchPostComments(
      effectiveSubreddit,
      effectivePostData.id,
      commentLimit,
      this.feed.userId,
      accessToken,
    );

    const labels = await this.chromeLabels();
    // Returned as one concatenated string, deliberately: what this function
    // returns is what `enrichOne()` measures with `hasBodyContent()`, and a
    // bare link post's body renders nothing at all -- only its comments do.
    // Return the body alone and every such reload fails as "no body". The two
    // halves are separated again in processContent() below, one stage later,
    // so the stored block tree still gets a marked comment section.
    const postContent = await buildPostContent(
      effectivePostData,
      commentLimit,
      effectiveSubreddit,
      labels,
      this.feed.userId,
      crosspost,
      comments,
    );
    this._lastReloadedCommentsHtml = postContent.comments ?? null;
    return postContent.body + (postContent.comments ?? "");
  }

  override async processContent(content: string, article: RawArticle): Promise<string> {
    const labels = await this.chromeLabels();
    let headerHtml = article.header_html as string | null | undefined;

    if (headerHtml === undefined) {
      const includeHeaderImage = (this.feed.options?.include_header_image as boolean) ?? true;

      if (this._lastReloadedHeaderImageUrl !== undefined) {
        // Reload path: finalizeArticles() never ran (see reload.ts), so the
        // _reddit_* fields it would key off of were never on this article --
        // fetchArticleContent() stashed the same information on the instance
        // instead. Rebuild the real header/video/YouTube-thumbnail facade
        // from that, rather than falling through to header_data below, which
        // would otherwise just be article.identifier's og:image (the
        // subreddit icon for a bare post permalink -- see
        // suppressesHeaderExtraction above).
        const built = await this._buildHeaderForArticle(
          content,
          article.name,
          includeHeaderImage ? (this._lastReloadedHeaderImageUrl ?? null) : null,
          this._lastReloadedVideoUrl ?? null,
          includeHeaderImage ? (this._lastReloadedVideoInfo ?? null) : null,
        );
        headerHtml = built.headerHtml;
        content = built.content;
      } else if (includeHeaderImage) {
        const headerData = article.header_data;
        if (headerData) {
          headerHtml = buildHeaderHtml(labels, getHeaderImageRef(headerData), article.name);
        }
      }
    }

    // Aggregation (enrichArticles()) stashes the section on the article;
    // reload has it on the instance instead, concatenated onto the end of
    // `content` by fetchArticleContent() above. Either way it reaches
    // formatArticleContent() as `commentsContent` and is wrapped in
    // ARTICLE_COMMENTS_CLASS, so the same post produces the same block-tree
    // shape whichever path built it -- which it did not until this split
    // existed. splitTrailingComments() is a no-op unless the suffix matches
    // exactly, so a stale stash or a rewritten body simply falls back to the
    // concatenated form rather than slicing prose off the article.
    let commentsHtml = (article._reddit_comments_html as string | null | undefined) ?? null;
    if (commentsHtml === null && this._lastReloadedCommentsHtml) {
      const split = splitTrailingComments(content, this._lastReloadedCommentsHtml);
      content = split.body;
      commentsHtml = split.comments;
    }

    return formatArticleContent(
      content,
      article.name,
      article.identifier,
      labels,
      null,
      null,
      commentsHtml,
      headerHtml,
    );
  }
}
