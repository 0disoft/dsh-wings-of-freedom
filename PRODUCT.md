# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

DSH owners and operators who run the Wings of Freedom request-boundary plugin: they inspect live model requests and gate decisions, adjust protection and limits, and run or compare research jobs. They work in a dense operator context, often in short sessions while a session or experiment is active. (Inferred from the repository and the design brief; not separately interviewed.)

## Product Purpose

Give one owner a local control surface for observing and steering an AI request boundary: see what passed or was refused, keep protection and limits configured correctly, and run/compare AE-CoT research without leaving the DSH web console.

## Positioning

An independent, host-native plugin rather than a standalone dashboard: it rides DSH's slots, theme tokens, auth, and API v2, and treats research and request-boundary policy as one operational surface.

## Operating Context

Rendered inside the DSH web shell (`settings.section` and `main` slots) in light or dark host themes. Operators watch live SSE events with polling fallback, read request and audit tables, adjust settings in a simple summary or Advanced view, and compare archived runs. The interface must stay usable from wide desktop panels down to a narrow sidebar or mobile-width viewport.

## Capabilities and Constraints

- Requests: gate state, request totals/tokens/cost/refusals, search, error filter, master-detail inspector, gate/live audit filters and virtualized table, CSV/JSON export.
- Control: status summary with auto-apply switch, four transaction states, undo, attention links, forecast; Advanced keeps all ten sections, config diff/reload/restore, raw config, exceptions, recovery.
- Research: goal, parameters, run, preview, stop, profile collection, taxonomy, progress/history/answer/prompt, archived runs and comparison.
- Jobs: job list with cancel/resume, detail, events, event pagination.
- API base `/plugins/wings-of-freedom/api/v2`; host CSS variables (`--dsw-alias-*`, `--ds-font-family-code`) supply theme and type; the client bundle target is `<=120,000` bytes; views are mounted from `lib/client-views/` and `panel.css` is served at runtime.
- The visual renewal adds no new routes or data sources; existing functionality and response shapes stay intact, apart from an additive `target: "scopes"` hint on relax alerts used for panel navigation.

## Brand Commitments

Wings of Freedom name and existing DSH slot/label identity. No logo change, no external imagery. The interface should read as a precise field instrument for research and protection, not generic enterprise SaaS.

## Evidence on Hand

Real view state shapes in `lib/client-views/`, mock fixtures in `test/client-console.test.js`, local preview harness built from the real `client.js` and `panel.css` with representative request/audit/research/job data. No production analytics or user quotes are available; none are invented.

## Product Principles

1. Protection and attention first: current gate/arm/preset/auto state and unresolved issues should be readable before details.
2. One continuous operator sheet: use alignment, hairlines, and order instead of nested cards or repeated containers.
3. Never hide core filters or warnings; reserve disclosure for genuinely secondary material (and avoid it when a clear inline layout fits).
4. Data stays literal: IDs, endpoints, scores, costs, and timestamps use tabular numerals and readable grouping; no invented claims.
5. Preserve task affordances and keyboard access while tightening visual noise.

## Accessibility & Inclusion

Existing labels, `role=switch`, `aria-pressed`, tablist/tab/tabpanel, focus-visible styles, and keyboard navigation must remain. Contrast comes from host theme tokens plus the derived accent; light and dark modes were both reviewed.
