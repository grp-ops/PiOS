# web-access

Pi extension for public-web reads. Source and checks live in this package.

## Tools

- `webfetch`: one public HTTP(S) URL as Markdown, text or raw HTML; a 5 MiB response cap.

- `websearch`: Exa or Parallel MCP search; normalized citations, bounded provider errors and a 256 KiB response cap.

## Boundaries

- DNS answers are checked and pinned for each connection. Private destinations, credentialed URLs and HTTPS downgrades are refused.

- Omitted untrusted output is not written to a local file. Raw HTML and external text remain untrusted input.

## Check

`bun run check` from this directory.
