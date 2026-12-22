---
description: "BLE subtraction pass: audit both trees' force-loaded instructions (BitterLessonEngineering)."
argument-hint: "[file or rule set for a QuickCheck]"
---

# BLE pass

If no specific file or rule set was passed as an argument, this assumes that the principal has seen `⚠ BLE pass due: <condition>` in their TUI. Before proceeding, double check when the last ble pass was run. If a ble subtraction pass was run less than 30 days ago, this is most likely a display or code level issue in pi to track down.

Load `BitterLessonEngineering` with the `Skill` tool and follow its intent routing for: $ARGUMENTS

The audit covers both trees' force-loaded instruction sets. Claude tree (`~/.claude`): the appended system prompt, CLAUDE.md and its startup files, settings dynamicContext, the skill listing. Pi tree (`~/.pi/agent`): AGENTS.md and its @imports, prompt templates, the pi skill descriptions, and the instruction context this session carries (addenda, dynamic context, injected contracts). Arguments naming a file or rule set run the QuickCheck intent on those instead of the full Audit.
