# Vendored browser dependencies

These modules are served locally with MiniCodeBridge. The browser does not load
dependencies from a CDN, and the production server does not need Node.js.

| Package | Version | Upstream | License |
| --- | --- | --- | --- |
| Marked | 18.4.0 | https://github.com/markedjs/marked | MIT (see `marked-LICENSE.txt`) |
| DOMPurify | 3.5.1 | https://github.com/cure53/DOMPurify | Apache-2.0 (see `dompurify-LICENSE.txt`) |
| PrismJS | 1.30.0 | https://github.com/PrismJS/prism | MIT (see `prism-LICENSE.txt`) |

`manifest.json` records exact npm tarball URLs, original module paths and SHA-256
hashes. Marked and DOMPurify module bytes are unchanged; Marked's `.js` file is
stored as `.mjs`. Upstream source-map comments are retained, but source maps are
not shipped.

Prism contains only its core and markup, CSS, C-like, JavaScript, JSON, Python,
PowerShell, Bash, SQL, C, C++, C#, TypeScript, JSX, TSX and diff components.
The upstream minified components are unchanged and individually hashed in the
manifest. They are concatenated inside a small isolated ES-module wrapper,
which disables global registration, automatic DOM scanning and worker message
listeners. No language-loader or other plugin is included. `code-view.mjs`
uses `Prism.tokenize()` and constructs text nodes/spans itself; Prism's HTML
renderer is never used. Input, line, token and nesting limits fall back to
complete plain text with the original copy action.

MiniLang is a small application-owned cosmetic grammar in `code-view.mjs`.
Its keyword/comment/string/number categories follow the lexer in
MiniLangCompilerPy `1.3.20`, revision
`bf7dec4c9ef2993b37e02e3de82b21d42928d2e2`; it is not a semantic parser or a
claim of support for later `.ml2` syntax. Unknown syntax remains literal text.

When upgrading, fetch explicit versions, preserve the license files, update the
manifest and run the Markdown security/formatting regression tests. Marked's
output is untrusted until DOMPurify has sanitized it. Application policy also
escapes raw HTML, checks link schemes, and renders images as explicit links so
conversation content cannot initiate image requests on its own.
