# Design

<!-- impeccable:design-schema 1 -->

## World

Ruled field instrument. The console behaves like a lab/ops instrument sheet: a quiet host-colored ground, fine horizontal rules, compact readout strips, precise mono data, and one oxidized-green signal accent. It refuses stacked rounded cards, nested boxes, decorative icons, and the generic purple SaaS chrome of the previous panel.

## Direction contract

- **THESIS:** Protection and request evidence should read like a calibrated instrument, not a dashboard made of cards. The category default refused: rounded panels floating in whitespace with every section styled the same.
- **OWN-WORLD:** Host alias tokens for ink/surfaces plus one accent mixed from the primary label and `#0f766e`; tabular numerals; mono only for IDs, endpoints, events, score/cost data; hairline section rules; borderless secondary actions; filled-but-borderless fields; one custom toggle.
- **STORY:** The operator immediately reads protection and auto-apply state, sees what needs attention, then moves into live calls, audit evidence, research runs, or job detail without visual noise or hidden filters.
- **FIRST VIEWPORT:** Compact title row with live indicator, language/instance controls, Refresh and arm switch; four text tabs with a short accent underline; a ruled metric strip; then the active task (request search + master-detail inspector, status summary, research goal, or job list).
- **FORM:** Operate-mode continuous sheet; section index links all ten Advanced sections. No layout seed was rolled; the direction was pinned by the explicit brief and the design research below.
- **FINISH:** The build was reviewed in local preview renders at 1280px and 430px, light and dark; findings were fixed before shipping. The visual system and tokens are recorded here; this is an intentional CSS/markup renewal, not a new product surface.

## Tokens

Defined on `.wf` in `lib/client-views/panel.css`:

- `--i`, `--m`: host `--dsw-alias-label-primary` / `--dsw-alias-label-secondary`.
- `--wf-line`, `--wf-line-strong`: 10% / 18% primary-label mixes for rules and field edges.
- `--a`: `color-mix(in srgb, var(--i) 62%, #0f766e)` — the single accent; on light it reads dark verdigris, on dark it reads pale teal.
- `--wf-accent-soft` / `--wf-accent-tint`: 13% / 17% accent mixes for selection, active states, and focus support.
- `--wf-field` / `--wf-field-hover`: 4% / 6.5% primary-label mixes for borderless inputs and quiet hover tints.
- `--wf-raised`: host `--dsw-alias-bg-layer-2` for sticky table headers and index surfaces.
- `--wf-on-accent`: host `--dsw-alias-label-primary-inverted` so filled accent buttons stay legible in both themes.
- `--wf-error`: host `--dsw-alias-label-error` fallback `#c0392b`.
- `--wf-warn`: `color-mix(in srgb, var(--i) 52%, #b45309)` for warning state.
- `--wf-mono`: host `--ds-font-family-code` fallback system monospace.

## Type and rhythm

- One inherited UI sans family; no display face in controls or data. Fixed sizes: title 22px/700, section heading 15px/650, body 13.5px/1.5, labels 11.5px, readout values 18px/650, table 12.5px, mono data 11–12px.
- Section rhythm: 26px between top-level sections, 24px padding above ruled separators, 14px section-head margin, 12–14px form gaps, 10px row padding.
- Alignment: labels left, values right in fact lists and numeric tables; readout strips share a baseline across columns; controls align to the same 30–34px height in dense rows; action clusters align to the right of section heads.

## Components

- **Readout strip:** top/bottom hairline, auto-fit columns with vertical rules, small muted label over a larger tabular value. Used for Requests summary, Control status, Research run state, Jobs detail, and Observability.
- **Tabs:** text-only row, active tab gets a 2px accent underline and primary ink; no pill tabs.
- **Buttons:** transparent by default, hover tint only; primary is a filled accent button; danger is text-red with a tinted hover; disabled is dimmed. Header arm control uses `aria-pressed` with accent tint and a small state dot.
- **Fields:** borderless filled 5px-radius controls with hover tint and accent border on focus; search uses the same filled field. Native form-control paint is removed with `appearance: none` so dark mode stays on the host palette; `select` gets a small inline SVG chevron data URI (no icon font or runtime dependency).
- **Audit filters:** two always-visible rows (Search/Audit/Scope/Status and Model/Level/From/To). The previous `<details>` disclosure and its triangle were removed.
- **Master-detail:** request list and facts split with a hairline divider, selected row uses full-width accent tint (no one-sided bar); facts are ruled key/value rows, not rounded cards.
- **Tables:** sticky muted headers, 34px rows for virtualization, right-aligned numerics, terminal endpoint truncation with `title`; audit table uses fixed columns and horizontal scroll on narrow screens.
- **Advanced index:** sticky, hairline-bounded contents strip with all ten section links (conditional Policy pack / Eval summary included only when present).
- **Switch:** custom 32×18 CSS switch with 180ms-eased track/thumb, checked accent state, disabled state; native checkbox semantics preserved.

## Motion

Only state feedback: 160–190ms ease transitions for background/color/border on buttons, fields, rows, tab selection, and switch thumb. No page-load choreography, no decorative animation. Reduced-motion is not needed beyond these short color transitions, but users can disable them at OS level.

## Responsive rules

- Container queries on `wings` (not viewport): at `<=720px`, header actions move to a second row, inspector and split/history/jobs sections stack, filter rows use two columns, the section index becomes static and horizontally scrollable, metrics use two columns, and the fifth odd metric spans.
- At `<=430px`, tabs stay on one line and scroll horizontally; fields stack where needed; titles and actions keep 14px side padding.
- Audit table keeps a minimum width and scrolls horizontally rather than crushing endpoints or codes.

## Research basis

- Linear's design team, *How we redesigned the Linear UI (part Ⅱ)* (Karri Saarinen, Yann-Edern Gillet, et al., 2024): reduce visual noise, align labels/controls, increase navigation hierarchy and density, and generate theme levels from a small token set rather than hand-picked colors. Applied here as host-derived tokens, a single accent, hairline rhythm, and deliberate alignment inside dense rows. https://linear.app/now/how-we-redesigned-the-linear-ui
- Sentry's redesign, *Sentry has a bold new look* (Jesse Box): the product had looked like generic enterprise software while the brand was distinct; interface patterns can be product-specific rather than literal copies of physical objects. Applied here as a field-instrument sheet with readout strips and ruled inspectors instead of generic cards. https://blog.sentry.io/sentry-has-a-bold-new-look/

## Review record

Local previews built from the real `client.js` + `panel.css` with representative request, audit, config, insights, research, and job fixtures. Reviewed desktop light/dark, mobile light, and the full Advanced/Research pages. Fixed after review: header action wrapping caused by full-width selects, alert classes turning inline statuses into boxes, unbalanced audit filter rows, truncated status codes, odd mobile metric rows, raw-config Save stretching to full width, the relax warning targeting the wrong section, and native form-control paint overriding the dark header palette (fixed with `appearance: none` plus a custom select chevron). Verdict: approved for the 2.7.0 tree.

## Files

- `lib/client-views/panel.css` — complete ruled-instrument stylesheet and tokens.
- `lib/client-views/requests.js` — always-visible audit filters, cost formatting, endpoint title.
- `lib/client-views/control.js` — severity hooks, auto-line spacing, relax alert targets.
- `lib/client-selectors.js` — provider count copy.
- `lib/insights.js` — relax alert target `scopes`.
- `lib/client-i18n.js` — label clarity (`Categories`, `Input/cache/out`, etc.).
- `PRODUCT.md` — product truth and constraints used for this work.
