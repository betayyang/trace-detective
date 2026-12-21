# TraceDetective — ablation + held-out matrix

- **Generated**: 2026-12-21T14:48:31.886Z
- **Started**: 2026-12-21T14:47:18.701Z
- **Model**: deepseek-v4-flash-0731
- **Base URL**: https://dashscope-intl.aliyuncs.com/compatible-mode/v1
- **Suite**: heldout
- **Repeats**: 3
- **Store isolation**: per scenario (only the diagnosed scenario is in the sandbox)
- **Git commit**: ed3e15c+dynamic-hint

> **How to read the ablation rows.** v2-no-integrity and v2-no-correlation keep the v2 protocol prompt, which still
> tells the model to use the removed field / tool. Those rows measure "v2 with that piece missing and the prompt
> unchanged", not the isolated net contribution of the piece.

## Suite: heldout (1 scenarios × 3 repeats)

| Variant | Accuracy, lenient | Accuracy, strict | Per repeat (lenient / strict) | Avg input tok | Avg tool calls | Empty results / run | p50 ms | p95 ms | Step-cap hits | Guard trips | Errors |
| :--- | ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v2 | 0/3 (0.0%) | 0/3 (0.0%) | 0 / 0 of 1, 0 / 0 of 1, 0 / 0 of 1 | 9645 | 6.0 | 3.0 | 11623 | 12301 | 0 | 3 | 0 |
| v2-dynamic-hint | 3/3 (100.0%) | 3/3 (100.0%) | 1 / 1 of 1, 1 / 1 of 1, 1 / 1 of 1 | 15810 | 8.0 | 2.0 | 12976 | 13073 | 0 | 3 | 0 |

### Per scenario (strict passes out of 3; "lenient N" shown only where it differs)

| Scenario | Class | Expected | v2 | v2-dynamic-hint |
| :--- | :--- | :--- | :---: | :---: |
| heldout-orphan-refund-message-id † | broken-async | `refund-worker` | 0/3 (refund-service) | 3/3 |

† Co-designed with the detector before the freeze — not an independent held-out probe.

Lenient = the original scoring: an accepted service named anywhere in the answer counts. Strict = the parsed
"Suspected root cause service" must equal an accepted service. Held-out scenarios are always scored strictly.
Every strict FAIL must be read by hand before it is reported: the parser can misread free-form answers.
