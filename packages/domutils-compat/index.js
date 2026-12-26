// domutils 4 fixes six denial-of-service advisories (GHSA-42h4-gpjh-8xhf and
// siblings) that no 3.x release does, but it dropped these deprecated
// re-exports, and cheerio 1.2.0's cheerio-select and css-select 5 still read
// them off domutils. Without them every selector throws
// "adapter.isTag is not a function". See "Dependency versions" in CLAUDE.md
// for when this package can go.
export * from "domutils-v4";
export { hasChildren, isCDATA, isComment, isDocument, isTag, isText } from "domhandler";
