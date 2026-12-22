# pi-polish, LifeOS tool renderer

Tracked local copy of `pi-polish` 0.1.19 by Thomas van Dongen (MIT). `extensions/tools.ts` and `extensions/command.ts` came from the installed npm tarball on 2026-12-08. `LICENSE` retains the upstream license. The unmodified upstream chat chrome is not included: `../../extensions/Chrome.ts` owns messages and status.

Pi loads this package by local path from `../../settings.json`. It does not load `npm:pi-polish`, so upstream updates cannot replace these tool-row changes. Dependencies are installed locally with `bun install --ignore-scripts`; optional peer metadata keeps Pi's host packages out of this copy, and `node_modules/` is untracked. Upstream changes are reviewed and merged deliberately, never installed over this copy.

The local changes add the `webfetch`, `websearch` and `web_search` names to folded rows. Custom LifeOS tools with their own renderer remain separate. `bun test ../../test/pi-polish.test.ts` checks tool rows and history grouping.
