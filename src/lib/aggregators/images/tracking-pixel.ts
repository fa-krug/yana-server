/**
 * The one definition of "too small to be content", shared by the two places
 * that refuse a tracking pixel: `storeImageBytes()` (`./store.ts`), which
 * measures the bytes it was handed, and `parseBlocks()`
 * (`../blocks/parser.ts`), which only has the `<img>`'s declared attributes
 * because body images are referenced by remote URL and never stored. Both
 * must agree on the rule, so neither restates it.
 *
 * Imports nothing: the parser is reachable from modules that must not pull
 * `getDb()`/`fs` into their graph, which is why this is not in `./store.ts`.
 */
export const TRACKING_PIXEL_MAX_DIMENSION = 1;

/** Both dimensions at or below the limit -- a 1x1 (or 0x0) image. */
export function isTrackingPixelSize(width: number, height: number): boolean {
  return width <= TRACKING_PIXEL_MAX_DIMENSION && height <= TRACKING_PIXEL_MAX_DIMENSION;
}
