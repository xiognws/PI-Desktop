# Qoder conversation-body baseline

Reference study for the transcript (`会话正文`) restyle: what Qoder CN does,
measured from its shipped renderer, and how Pi ports it. This is the source
document for the transcript metrics; the product rules live in
[`docs/spec/04-ux/07-ui-design-system.md`](../spec/04-ux/07-ui-design-system.md)
and [`08-component-spec.md`](../spec/04-ux/08-component-spec.md).

## 1. Source and method

- Application: **Qoder CN 0.5.21** (`/Program Files/Qoder CN/resources/app.asar`).
- Renderer assets extracted read-only with `@electron/asar`:
  - `styles-*.css` — the single generated stylesheet (Tailwind v4 utilities,
    tokens, font-size modes, `corner-shape` utilities).
  - `chunk-0-*.js` — chat timeline: user row, assistant article, prose wrapper,
    activity disclosures.
  - `chunk-1-*.js` — Markdown component map: headings, paragraphs, lists,
    quotes, links, code blocks, tables.
- Every metric below is quoted from a rendered class string or a CSS rule in
  those files. Where a value is inferred (for example a hover tone whose hex was
  not in the palette table), it is marked as such.
- Qoder obfuscates its CSS variables (`--qb80236` = `primary-bg`, `--qe14ab4` =
  content width). Names in this document are the semantic Tailwind names from
  the class strings, not the hashes.

## 2. Shell geometry

| Fact | Evidence |
| --- | --- |
| Content column `max-width: 768px`, centred | `mx-auto w-full max-w-[var(--qe14ab4)] px-5`; `--q5e5259: 768px` (968px at `data-ui-scale=large/extraLarge`) |
| Horizontal page padding `20px` each side | the same `px-5` |
| Usable transcript measure `728px` | 768 − 2×20 |
| Assistant text inset `8px` each side → `712px` measure | text part wrapper `px-2 text-text` |
| Timeline top/bottom inset `24px` | virtualizer `paddingStart: 24 (+52 with banner)`, `paddingEnd: 24` |
| Between prompt and its reply `24px` | turn section `flex flex-col gap-6` |
| Between one turn and the next `20px` | timeline row `pb-5` |
| Between answer parts `12px` | assistant article `space-y-3` |
| Default UI font | `-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif` |
| Corners are squircles | `squircle-lg` = `corner-shape: squircle; border-radius: .5rem`; `squircle-2xl` = `1rem` |

The 20px/24px pair is the whole vertical rhythm: the answer opens 24px under
its prompt, the next prompt opens 20px under the answer.

## 3. Font-size modes

Qoder exposes a body-size setting that rewrites chat text through `!important`:

| Mode | Body | Line height | `code` / `pre` |
| --- | --- | --- | --- |
| small | 13px | 24px | 12px |
| medium (default) | 14px | 24px | 13px |
| large | 16px | 28px | 14px |

The rule targets the text parts and their `.markdown-body`, `p`, and `li`, plus
the composer editor. **Headings keep their fixed pixel sizes** in every mode,
so the heading/body relationship changes with the setting. The user bubble is
not covered by this rule: it stays 12px/16px.

## 4. User turn

Row: `relative flex justify-end group min-w-0 w-full`.
Column: `flex flex-col items-end gap-2 max-w-[752px] min-w-0 w-full`.

Bubble:

```text
squircle-2xl relative max-w-full overflow-hidden bg-primary-bg
px-[13px] py-2.5 text-xs font-normal leading-4 text-text
whitespace-pre-wrap break-words
transition-[background-color,max-height] duration-200
[max-h-none | max-h-[100px]] [cursor-pointer group-hover:bg-primary-bg-hover]
```

- Text **12px / 16px**, padding **10px 13px**, uniform **16px squircle**.
- Solid `primary-bg` plate (#f2f4f2 light / #14261c dark), not a translucent
  wash; a one-step darker hover fill when the bubble is collapsed/clickable.
- Long prompts clamp to **100px** and expand on click. A 40px
  `bg-gradient-to-t` fade from the bubble fill sits over the clipped edge
  (`data-user-message-overflow-indicator`).
- Below the column: a **4px slot** (`relative h-1 w-full`) holding an
  absolutely positioned action row (`absolute right-0 top-0 flex items-center
  gap-1 opacity-0 group-hover:opacity-100`), so actions never reserve layout
  height. Timestamp `mr-1 text-xs tabular-nums text-text-quaternary`; ghost
  icon buttons `size-4 text-text-tertiary`.
- The bubble is the click target for expand/collapse and copy; selection is
  suppressed while clicking.

## 5. Assistant turn

Article: `group/response relative space-y-3 transition-colors duration-150`.
Parts are separated by **12px**. A revealed/selected article adds
`squircle-lg bg-fill-quaternary`.

Text part wrapper: `px-2 text-text` inside the article.

### 5.1 Prose

Wrapper utilities applied to the rendered Markdown:

```text
[&_p]:leading-7 [&_p:not(:first-child)]:mt-4
[&_ul]:my-3 [&_ul]:ml-6 [&_ol]:my-3 [&_ol]:ml-6
[&_li>ul]:my-2 [&_li>ol]:my-2 [&_ul>li]:mt-1 [&_ol>li]:mt-1
[&_blockquote]:mt-6 [&_blockquote]:pl-6 [&_hr]:my-10
```

Effective at the default mode:

| Element | Value |
| --- | --- |
| body | 14px / 24px, primary ink |
| paragraph | no margin; **16px** above when not first child |
| h1 | **16px / 24px**, semibold, margin **32px top / 12px bottom** |
| h2 | **14px / 20px**, semibold, **32px / 8px** |
| h3 | **13px / 20px**, semibold, **24px / 8px** |
| h4 (base map, not overridden in chat) | 15px / 24px semibold, 16px / 4px |
| h5 | 14px / 24px semibold, secondary ink |
| h6 | 13px / 20px semibold, tertiary ink, uppercase |
| lists | 12px vertical, 24px inline start; nested lists 8px; items 4px apart |
| blockquote | 24px above, 12px below, 24px inline start, **2px primary left rail**, italic, quaternary ink |
| hr | **40px** above and below, 1px tertiary hairline |
| links | primary (brand green) ink, **medium weight, underlined** |
| strong | medium weight, primary ink |
| inline code | mono, chip `rounded bg-muted px-1.5 py-0.5`, code size (13px default) |

The chat heading ramp is deliberately small: an `h1` is only 2px above body
text and an `h3` is one step below it. Hierarchy comes from weight, ink, and
space above, not from document-scale sizes. Qoder leaves `h4`–`h6` on the base
map, so `h4` (15px) renders larger than `h2`/`h3`; that is an internal
inconsistency, not a pattern.

### 5.2 Code block

```text
group/code-block my-3 overflow-hidden rounded-lg bg-fill-tertiary text-text
  header: flex min-h-9 items-center justify-between gap-3 bg-fill-tertiary px-2 py-1.5
    icon chip: size-6 rounded-md bg-fill-tertiary text-text-secondary
    label: text-[12px] font-medium leading-4 text-text
  body: overflow-auto px-4 py-3, Shiki editor background + foreground
```

- Card radius **8px** (Qoder `radius-lg: .5rem`), margins **12px**.
- Header **36px** tall, 8px horizontal padding, 24px icon chip, **12px medium**
  primary label.
- Body padding **16px / 12px**; `code`/`pre` reset to transparent so the Shiki
  plate owns the palette.

### 5.3 Table

```text
wrapper: group/markdown-table relative min-w-0 max-w-full mb-3 mt-5
surface: overflow-x-auto rounded-xl border border-border-quaternary bg-fill-secondary
table:   w-full border-separate border-spacing-0 text-[13px] leading-5 text-text
thead:   h-9 text-text-secondary
th:      h-9 min-w-[90px] whitespace-nowrap px-4 py-0 text-left text-xs font-medium leading-4
td:      border-b border-border-quaternary bg-bg-base px-4 py-2.5 text-text
tbody:   first/last cells rounded-xl, last row border-b-0
```

- One rounded **12px** surface, **1px** hairline, fill-secondary shell.
- Header band is the shell fill; **no zebra striping**, no row hover wash.
- Header cells **36px** tall, **12px medium** secondary, 16px horizontal
  padding, never wrap. Body cells **13px / 20px**, 16px / 10px padding, page
  background, 1px bottom rules, no rule under the last row.
- Wrapper spacing: **20px above / 12px below**.

### 5.4 Activity and tool disclosures

Header button:

```text
group !grid min-h-8 w-full grid-cols-[20px_minmax(0,1fr)] items-center gap-2
rounded-md py-1.5 text-left text-[13px] leading-5 text-text-tertiary
hover:text-text-secondary
```

- **32px** minimum height, 6px vertical padding, 8px gap, 20px icon column.
- **13px / 20px** tertiary label; hover steps to secondary ink, no fill on the
  chat-level row.
- Icon chip: `size-5 rounded-[6px] border border-border-tertiary bg-bg-base
  text-[10px] text-text-tertiary`.

## 6. Palette (Qoder CN)

| Role | Light | Dark (forest) |
| --- | --- | --- |
| `bg-base` | `#ffffff` | `#0e0e0e` |
| `bg-container` | `#ffffff` | `#111110` |
| `primary-bg` (user plate) | `#f2f4f2` | `#14261c` |
| `text` | `#141414` | `#eeeeeb` |
| `text-secondary` | `#636261` | `#b4b4ac` |
| `text-tertiary` | `#838280` | `#7b7b74` |
| `text-quaternary` | `#aaa9a8` | `#585853` |
| `fill-secondary` (table shell) | `#efefef` | `#292926` |
| `fill-tertiary` (code card) | `#f6f6f6` | `#22221f` |
| `fill-quaternary` (revealed answer) | `#fcfcfc` | `#22221f` |
| `border-tertiary` | `#e6e6e6` | `#292926` |
| `border-quaternary` | `#eeeeee` | `#20201e` |
| `primary` (brand/link) | `#4b6f5a` | `#5cb870` |

The transcript is otherwise near-monochrome. The brand colour appears only in
links, the blockquote rail, focus, and a few status glyphs.

## 7. Port to Pi

### 7.1 Mapping

| Qoder | Pi |
| --- | --- |
| `--qe14ab4` 768px | `--chat-content-max-width` |
| `px-5` 20px | `.thread-content` inline padding |
| `pb-5` 20px / `gap-6` 24px | `.message-row` assistant/user paddings (8/12 + 12/12) |
| `space-y-3` 12px | `.message-row.assistant .message-col` gap |
| `px-2` 8px answer inset | `.message-row.assistant .message-col` inline padding |
| `squircle-2xl` 16px | `--radius-lg` + `corner-shape: squircle` |
| `primary-bg` plate | `--ds-bg-tertiary` (solid neutral) |
| `text-xs leading-4` | `--text-sm` / `16px × --font-scale` |
| `bg-fill-secondary` table shell | `--ds-tile-deep` + `--ds-border-default` hairline |
| `rounded-lg` (8px) code card | `--radius-xs` |
| `rounded-xl` (12px) table | `--radius-md` |
| `text-primary underline` links | `--ds-accent` + underline |
| `border-primary` quote rail | `--ds-accent` 2px rail |
| `text-text-quaternary` | `--ds-text-muted` (see 7.2) |
| 14/24 body, 16/14/13 headings | `--text-base` / `24px × --font-scale`; `--text-lg` / `--text-base` / `--text-md` |

Pi has one global `--font-scale` (D343). Qoder's per-mode body size does not
exist in Pi, so every new metric is expressed as `px × --font-scale` where the
value is text-derived (line heights, rhythm) and as fixed px where Qoder itself
does not scale (1px rules, 2px rails, list indents, card padding).

### 7.2 Deliberate deviations

1. **Palette stays Pi's** (D703 charcoal + green accent). The Qoder hexes above
   are proportions, not paints: Pi maps them onto `--ds-tile*`,
   `--ds-border-*`, `--ds-text-*`, and `--ds-accent` so light and dark keep
   Pi's contrast guarantees.
2. **Quote ink is `--ds-text-muted`, not quaternary.** Qoder's quaternary is
   about 2.9:1 on white; quoted prose is still reading text, so Pi keeps the
   muted tier that clears body-text contrast.
3. **No 100px prompt clamp.** Pi's user plate has no expand/collapse control,
   so clamping would hide text with no way back. The plate renders the whole
   prompt and therefore has no hover fill either.
4. **Code-card surface stays the Shiki plate.** Qoder paints a `fill-tertiary`
   chrome band and an editor body; Pi's token tiers do not produce a
   contrasting band over One Dark Pro / One Light, so the card keeps its single
   Shiki surface and adopts Qoder's *geometry* (8px radius, 36px header, 12px
   label, 16/12 body padding, 13px code).
5. **`h4`–`h6` are made monotonic.** Pi does not reproduce Qoder's
   `h4 > h2` accident; the ramp is 16 / 14 / 13 / 13 / 12 / 11 with h6
   uppercase tertiary.
6. **D297 is narrowed, not dropped.** App chrome (composer, cards, panels)
   stays stroke-free. Transcript Markdown now uses the hairline and rail that
   Qoder's content components use, because the user-visible request was parity
   with Qoder's answer body: 1px table shell and cell rules, 1px `hr`, and a
   2px accent quote rail. The spec records this boundary.
7. **No revealed-answer plate.** Qoder tints a selected assistant article
   (`bg-fill-quaternary`); Pi has no article selection state, so the answer
   surface stays transparent.
8. **The action row reserves no reading height.** Qoder's `group/response`
   toolbar is invisible until the article is hovered. Pi lifts
   `.message-actions` out of flow (`position: absolute` under `.message-col`),
   paints it only on `:hover` / `:focus-within`, and keeps it keyboard
   reachable. A reply therefore sits at the same spot whether or not its
   actions are visible, which is what the 24px standing row used to break.
9. **The per-turn changes summary is Qoder's `本轮改动` file list.** Qoder
   ends an edit turn with a "changed files" block: a heading, then one row per
   file (`path +N −M`), and expanding a row shows that file's numbered diff in
   place, with the untouched regions between hunks folded to an
   "N unchanged lines" count. Pi's earlier `TurnChangesCard` rendered a
   disclosure of dense per-file rows that opened the Review panel; an
   intermediate revision grouped the paths as inline chips per status line.
   Both missed the mark: the block is a reading-time summary whose rows open
   the diff itself. The card is under the answer, now rendered in Qoder's shape
   from `summarizeTurnChanges` — one collapsed row per file, a row expanding in
   place to the message-owned numbered hunks (`ReviewChangeDetails`) with a
   fold banner between far-apart hunks, and a trailing shortcut to the Review
   panel. Every file is listed; the earlier `+N` fold past 12 is gone, as is
   the hover entry. Qoder writes its summary as prose, so its parenthetical
   annotations are model-authored and have no structured source here; Pi
   renders only the review metadata.
10. **Work folds per tool batch, inline, not per turn.** Qoder never hides an
    intermediate narration paragraph: its prose stays in the reading column and
    each batch of tool calls collapses to its own one-line row. Pi's earlier
    design folded the whole turn (narration included) into one top-level
    `TurnProcess` header, which is exactly the Qoder gap the user named. The
    turn now renders `.turn-narration` in the flow — narration fragments in
    `--ds-text-secondary`, each activity batch as its own `ProcessActivityGroup`
    header, standalone `Bash`/run rows between them — with the answer in primary
    ink below. No top-level disclosure hides the narration; only the batches
    fold, and `Auto-fold finished groups` still decides settled-batch defaults.
    The display modes keep their per-batch grouping; they no longer describe an
    outer fold.

### 7.3 Verification

- `apps/desktop/test/transcript-style.test.mjs` pins the rhythm, plate, and
  prose metrics this document defines.
- `apps/desktop/test/markdown-prose-style.test.mjs` pins the prose/heading
  ramp.
- `apps/desktop/test/turn-process-header.test.mjs` and
  `turn-process-header-style.test.mjs` pin the inline narration column: prose in
  secondary ink, per-batch group headers, and the absence of the old top-level
  fold (`turn-process`).
- Static preview screenshots (real stylesheets, dark + light) are generated
  from `tmp/preview` during development; they are not part of the product.
