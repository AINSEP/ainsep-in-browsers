// web-ext's linter uses css-select 5 and cheerio-select 2, which read these guards from domutils.
// domutils 4 has the security fixes but no longer re-exports them. Delete this package and its
// override once addons-linter depends on a cheerio release that uses domutils 4.
export * from 'domutils-patched';
export { hasChildren, isCDATA, isComment, isDocument, isTag, isText } from 'domhandler';
