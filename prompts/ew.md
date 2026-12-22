---
description: "Extract wisdom from a URL, YouTube link, file, pasted text, or this conversation. Optional depth: instant, fast, basic, full, comprehensive; full by default."
argument-hint: "[instant|fast|basic|full|comprehensive] <url | youtube | file | text | this>"
---

# ew: Extract wisdom (quick)

Alias for the **ExtractWisdom** skill's **Extract** intent.

- `/ew <url>`: Full extraction of that source

- `/ew fast <url>`: Fast level (3 sections of 3)

- `/ew this`: Extract from the current conversation's subject

Load `ExtractWisdom` with the `Skill` tool and run its Extract intent for: $ARGUMENTS

If the arguments are empty or are "this" / "that", extract from the most recent source in context rather than asking which one.
