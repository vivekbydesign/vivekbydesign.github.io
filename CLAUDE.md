# FDE Design Deck — Project Context

## What This Is
A live HTML presentation deck for a Microsoft FDE / design Lunch & Learn.
Core theme: **Code as a design material** that supports iteration, storytelling, and shipping.

## Tech Stack
- Static HTML/CSS/JS — single `index.html` for the deck
- `server.cjs` — local Node.js server (loads `.env`, proxies AI chat + audience poll)
- Azure Static Web Apps (production hosting)
- Azure Functions (serverless backend for audience poll)
- Azure OpenAI (`gpt-4o`) for the floating AI chat widget
- `.env` file for local secrets (not committed)

## Deck Structure (index.html)

All slides are `<section>` elements. Sections with `data-label` appear in the left side-nav.
Navigation: arrow keys / slide-nav widget (bottom-left). Chat widget: bottom-right.

| # | Section ID | data-label | data-dark | Notes |
|---|-----------|------------|-----------|-------|
| 1 | `#hero` | Cover | false | Title slide — keep as is |
| 2 | `#audience` | Audience | false | Live poll — keep as is |
| 3 | `#intro` | Overview | true | ASCII orb, "Code as a Design Material" |
| 4 | `#old-way` | Context | false | Linear diagram: PM Spec → Figma → Code |
| 5 | `#new-model` | New Model | false | One artifact, three roles (iteration/story/ship) |
| — | `#pillars` | Chapters | false | Three-card overview of the three chapters |
| 6 | `#ch01` | Iteration | true | Dark chapter intro — keep exactly as is |
| 6.1 | `#ch01-agents` | — | false | What we do: feeding transcripts into agents |
| 6.2 | `#ch01-design-system` | — | false | What we do: design system in code (demo TBD) |
| 6.3 | `#ch01-watchout` | — | false | Watch for: premature convergence, over-polish, blurred purpose |
| 7 | `#ch02-intro` | Storytelling | true | Dark chapter intro matching ch01 style |
| 7.1 | `#ch02` | — | false | "Can I try it?" editorial concept slide |
| 7.1b | `#demo` | — | false | Live embedded demo (vibe coding provocatype) |
| 7.2 | `#ch02-narrated` | — | false | Narrated guides placeholder |
| 7.3 | `#ch02-watchout` | — | false | Watch for: false confidence, lost narrative, expectations |
| 8 | `#ch03-intro` | Shipping | true | Dark chapter intro matching ch01 style |
| 8.1 | `#ch03` | — | false | Close the gap — PR approach |
| 8.2 | `#shipping` | — | false | What we've done + watch for |
| 9 | `#collab` | Collaboration | false | Cross-cutting: collaboration challenges |
| 10 | `#tools` | Closing | true | Getting started + FAQ/bot links |
| — | `#team` | Team | false | Vivek Shankar + Xi Yang |

## Key Design System Variables
```
--cream: #f3ede4    background
--ink: #1a1a1a      text / dark slides bg
--ink-mid: rgba(26,26,26,0.52)
--ink-light: rgba(26,26,26,0.25)
--border: rgba(26,26,26,0.13)
--purple: #c4aadf
--peach: #f0b87a
--blue: #a8cfe8
--green: #a8dfc4
--gl / --gr: left/right gutters (clamp-based)
--vpad: vertical padding
```

## Key CSS Patterns
- Section layout: `.s-pad` — full-viewport-height section with padding
- Headers: `.section-header` with `.badge`, `h2`, `p`
- Dark chapter intro: `.ch-statement-layout`, `.ch-headline`, `.ch-statement-body`, `.ch-loop-row`
- Two-col practice: `.practice-grid` → `.practice-col`
- Numbered list: `.num-list`
- Green positives: `.matters-list`
- Amber warnings: `.watchouts` → `.watchout-item`
- Impact grid: `.impact-row` → `.impact-item`
- Placeholder areas: `.placeholder-demo-area`

## Left Nav
Auto-generated from `section[data-label]`. Only major section headers have `data-label`.
Sub-slides (6.1, 6.2, 7.1 etc.) have no label and don't appear in the nav.

## Dark/Light Inversion
Sections with `data-dark="true"` trigger `.on-dark` class on the left nav, slide-nav, and chat trigger via `setActive()` in the nav JS.

## Floating Chat Widget
- Trigger: `#chat-trigger` (bottom-right, fixed)
- Overlay: `#chat-overlay`
- Uses `chatWidgetSend` / `chatWidgetAsk` (scoped to avoid conflict with faq.html's `sendMessage`)
- Requires `AZURE_OPENAI_ENDPOINT` + `AZURE_OPENAI_API_KEY` in `.env`

## Audience Poll
- Real-time food bubble cloud + theme cards + summary carousel
- Poll submission URL: `QNA_URL` const in script
- Backend polling: `BACKEND_URL` const (Azure Container Apps)
- SSE or polling fallback

## Other Pages
- `faq.html` — FAQ with left sidenav scroll-spy (scroll listener + scrollLocked flag)
- `about.html`, `team.html` — static pages, all have the floating chat widget
- `qna.html` — audience poll submission form (scanned via QR code)
