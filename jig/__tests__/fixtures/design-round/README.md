# Design round: Product list

## Recommendation

Recommended: B — the table shows twice as many products at 1280 px and keeps each price status in view at 360 px.

Options vary on: density

## Gallery

<!-- design-round:gallery -->

Screenshots are added by CI after this step merges.

<!-- /design-round:gallery -->

## Options

### A — Quiet

One card per product, with room around the price and its status.

- **Uses**: `EmptyState`, `ErrorDisplay`, `StatusPill`
- **New**: none
- **Trade-off**: easy to scan, but a long catalogue takes a lot of scrolling.

### B — Dense

A compact table with a sticky header and the status inline.

- **Uses**: `EmptyState`, `ErrorDisplay`, `StatusPill`
- **New**: a compact table row
- **Trade-off**: more products on screen, but the row actions need care at 360 px.

## Brief

Show a brand's products with each one's price status, including the empty list and a load failure.

## How to answer

Reply on [#42](https://github.com/example-org/example-app/issues/42) with `/decide 1 B` to take the recommendation, or use another letter. A note can follow on the next lines.

None fits? Redo it at your desk: see Design rounds in `/anvil`.
