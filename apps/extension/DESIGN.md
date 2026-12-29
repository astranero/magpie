# Vesper Design System

## Theme

**Vesper — Linear / Arc Precision.** The extension renders inside a browser side panel — a focused research
instrument where content canvas comes first and chrome recedes. Two high-craft palettes ship: **Obsidian Dark**
(`.dark`, default / dark-first flagship) and **Crisp Daylight** (`:root`), plus a **System** option that follows
the OS preference. The `.dark` class is toggled on `<html>` by `main.tsx` via `lib/theme.ts` (`resolveTheme` /
`loadStoredThemePref`), with seamless migration from legacy `magpie-theme` values (`village` / `ghibli` map
safely to `light`).

Borders are razor-thin hairlines (`1px`), corners are calm (`--radius: 0.5rem`), typography is unified in bundled
`Geist Variable` across both themes, and elevation uses layered `.shadow-card` and `.shadow-floating` depth
rather than bulky boxed chrome.

---

## Color

All tokens use HSL via CSS custom properties consumed by Tailwind (`hsl(var(--token))`), defined in
`src/sidepanel/index.css`.

### Obsidian Dark (`.dark` — default / flagship)

| Role | Token | Value | Hex approx |
|---|---|---|---|
| Background | `--background` | `hsl(228 16% 6%)` | `#0D0E12` |
| Foreground / ink | `--foreground` | `hsl(220 18% 93%)` | `#EAECF0` |
| Card surface | `--card` | `hsl(228 14% 9%)` | `#14161C` |
| Popover surface | `--popover` | `hsl(228 14% 11%)` | `#181B22` |
| Primary (accent) | `--primary` | `hsl(235 84% 73%)` — periwinkle indigo | `#808FFF` |
| Primary foreground | `--primary-foreground` | `hsl(228 28% 8%)` | `#0E101A` |
| Muted surface | `--muted` | `hsl(226 12% 13%)` | `#1D2027` |
| Muted text | `--muted-foreground` | `hsl(222 10% 60%)` | `#8E95A4` |
| Border | `--border` | `hsl(225 12% 16%)` | `#242730` |
| Destructive | `--destructive` | `hsl(0 74% 64%)` | `#EB5E5E` |
| Highlight (active/pending) | `--highlight` | `hsl(38 92% 62%)` | `#F5B642` |
| Ink panel (field log) | `--ink-panel` | `hsl(228 20% 5%)` | `#0A0B0F` |

### Crisp Daylight (`:root`)

| Role | Token | Value | Hex approx |
|---|---|---|---|
| Background | `--background` | `hsl(220 20% 98%)` | `#F8F9FB` |
| Foreground / ink | `--foreground` | `hsl(226 24% 11%)` | `#151823` |
| Card surface | `--card` | `hsl(0 0% 100%)` | `#FFFFFF` |
| Primary (accent) | `--primary` | `hsl(235 66% 52%)` — precision indigo | `#3B4BD8` |
| Primary foreground | `--primary-foreground` | `hsl(0 0% 100%)` | `#FFFFFF` |
| Muted text | `--muted-foreground` | `hsl(222 12% 42%)` | `#5E6474` |
| Border | `--border` | `hsl(220 14% 89%)` | `#DFE2E8` |
| Destructive | `--destructive` | `hsl(0 72% 46%)` | `#CA2121` |

Every foreground, primary, destructive, and muted-foreground token meets WCAG 2.1 AA (`>= 4.5:1`) against its
surface, enforced in `src/sidepanel/__tests__/index-regression.test.ts`.

---

## Typography

A single bundled webfont — `Geist Variable` (`@fontsource-variable/geist`) — ships across both Dark and Light
modes for consistent cross-platform rendering with zero system-font drift.

| Role | Spec |
|---|---|
| Base & Display | `'Geist Variable', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif` |
| UI chrome labels | Sentence case, `font-medium`, hairline alignment |
| Body / chat prose | `text-[13.5px]` / `prose prose-sm dark:prose-invert` via `@tailwindcss/typography` |
| Micro / data meta | `font-mono` with `tabular-nums` for citations, timestamps, word counts, model IDs |
| Math | KaTeX (`katex/dist/katex.min.css`) via `remark-math` + `rehype-katex` |

---

## Layout & Chrome Architecture

- **Zero bottom navigation bar** and **zero stacked top status bar**.
- **Single 42px unified top bar (`Header.tsx`)**:
  - Left: `VesperMark` + compact borderless workspace switcher + hover/focus rename & delete icon actions
  - Right: Compact icon-segmented `<nav>` (`Chat`, `Sources` with live active count badge, `Settings`) + collapse
- **Floating Precision Composer (`ChatComposer.tsx`)**:
  - Single floating `rounded-2xl` surface (`shadow-floating`, backdrop blur) hovering above the bottom canvas edge
  - Top micro-strip: `Auto | Sources | Web | General` radiogroup strictly above `#chat-input`, paired with compact
    `Local`/`Cloud` endpoint pill, optional `Page` context toggle, and two-step `Clear` action
  - Center: full-width borderless auto-growing textarea
  - Bottom bar: compact `AddContextButton`, `ModelSelect` pill, `Image` reply switch, and primary `Send`/`Stop`

---

## Primitives & Components

- **Base primitives** (`Button`, `Input`, `SelectTrigger`, `SelectContent`) default to `rounded-lg border` (1px
  hairline); `SelectContent` uses
  `rounded-lg border border-border bg-popover text-popover-foreground shadow-card`.
- **Regenerate (`RegenerateButton`)**: two-step inline confirmation — first click arms `"Replace answer?"` for
  3.5 s (resetting on timeout or blur); second click replaces the answer.
- **Field Log (`FieldLog.tsx`)**: obsidian `.ink-panel` surface with `VesperPulse`, `PhaseRail`, `SourceTally`,
  `ReadingProgress`, latest live status line, and collapsible `RawLogDrawer`.
- **Document Reader (`DocumentChrome.tsx`, `DocumentMarkdown.tsx`)**: compact ghost `Back` button, truncated
  title + subtle metadata, right-aligned `Cite` BibTeX copy + external link, and an editorial left-rail `[CITED]`
  highlight block.
- **Motion & Accessibility**: `@media (prefers-reduced-motion: reduce)` globally neutralizes animations,
  transitions, and smooth scrolling, and rests `.vesper-pulse-star` / `.vesper-pulse-ring`. Scrollbars remain
  keyboard-accessible (only opt-in `.no-scrollbar` hides visual thumbs).
