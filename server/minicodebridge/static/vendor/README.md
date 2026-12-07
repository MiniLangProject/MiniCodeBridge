# Vendored browser dependencies

These modules are served locally with MiniCodeBridge. The browser does not load
dependencies from a CDN, and the production server does not need Node.js.

| Package | Version | Upstream | License |
| --- | --- | --- | --- |
| Marked | 18.4.0 | https://github.com/markedjs/marked | MIT (see `marked-LICENSE.txt`) |
| DOMPurify | 3.5.1 | https://github.com/cure53/DOMPurify | Apache-2.0 (see `dompurify-LICENSE.txt`) |

`manifest.json` records exact npm tarball URLs, original module paths and SHA-256
hashes. The module bytes are unchanged; Marked's `.js` file is stored as `.mjs`.
Upstream source-map comments are retained, but source maps are not shipped.

When upgrading, fetch explicit versions, preserve the license files, update the
manifest and run the Markdown security/formatting regression tests. Marked's
output is untrusted until DOMPurify has sanitized it. Application policy also
escapes raw HTML, checks link schemes, and renders images as explicit links so
conversation content cannot initiate image requests on its own.
