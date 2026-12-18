---
charter: feature-doc
last-verified: 2026-11-06
---

# Fixture design system (v0)

This is the target the app is built towards. Where a page differs from this document, the page is
what changes.

Every pattern below is marked `Set by: human`. A survey records how far the app is from a rule; it
never rewrites the rule.

## The pick

| Area | Chosen | What it means |
| --- | --- | --- |
| Look and density | A, Guided path | Inter, generous spacing, soft corners. |

## Tokens

### Type

- **Page title**: `text-2xl font-bold tracking-tight text-gray-900`.
- **Meta and timestamps**: `text-sm text-gray-500`.

### Spacing, width and shape

- **Page container**: `mx-auto w-full max-w-5xl px-4 py-6 sm:px-6 lg:px-10 lg:py-8`, on every page.
- **Elevation**: one raised panel per screen, `border border-indigo-200 shadow-lg
  shadow-indigo-500/10`. Every other container is flat.

## Components

Existing shared components, and what v0 does with each.

| Component | Path | Pattern | In v0 |
| --- | --- | --- | --- |
| `EmptyState` | `components/states/EmptyState.tsx` | Empty state | Starting point for the shared empty state |
| `NavLinksDesktop` | `components/nav/NavLinks.tsx` | Side nav | Keep |
| `Toast`, `ToastContainer` | `components/ui/Toast.tsx`, `components/ui/ToastContainer.tsx` | — | Keep; restyle to the tokens |

## Patterns

### Primary button

- **Family**: buttons
- **Canonical**: none yet
- **Status**: pending
- **Signature**: `inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700`
- **Use when**: the one action that moves this screen forward.
- **Not when**: there is already a filled button on the screen; use a quiet link. For a
  destructive action, use the destructive button.
- **Usage**: the label says what happens, with the count when there is one ("Apply 118 price
  changes"). One per screen.
- **States**: default, hover, focus ring, disabled, busy.
- **Instances**: not surveyed yet
- **Set by**: human, direction round 2026-11-06

### Quiet link

- **Family**: buttons
- **Canonical**: none yet
- **Status**: pending
- **Signature**: `text-sm font-medium text-indigo-600 hover:text-indigo-700`
- **Use when**: every secondary action.
- **Not when**: it is the screen's main action.
- **Usage**: never inside a sentence.
- **States**: default, hover, focus ring.
- **Instances**: not surveyed yet
- **Set by**: human, direction round 2026-11-06

### Status pill

- **Family**: status pills and badges
- **Canonical**: none yet
- **Status**: pending
- **Signature**: `inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold`, with a 6px dot in `currentColor`
- **Use when**: the state of one thing.
- **Not when**: a count; use plain text.
- **Usage**: one size everywhere.
- **States**: the five tones.
- **Instances**: not surveyed yet
- **Set by**: human, direction round 2026-11-06

### Side nav

- **Family**: nav pills and tabs
- **Canonical**: `components/nav/NavLinks.tsx` `NavLinksDesktop`
- **Status**: reference
- **Signature**: `rounded-lg px-2.5 py-2 text-sm text-gray-700`; the current item `bg-indigo-50 font-semibold text-indigo-700`
- **Use when**: the brand-scoped sidebar.
- **Not when**: switching views inside a page.
- **Usage**: Home, Audit, Products, then Settings below a divider.
- **States**: default, hover, current, focus ring.
- **Instances**: not surveyed yet
- **Set by**: human, direction round 2026-11-06

### Next-step panel

- **Family**: cards and panels
- **Canonical**: none yet
- **Status**: pending
- **Signature**: the raised panel (`rounded-2xl bg-white p-6 sm:p-8 border border-indigo-200 shadow-lg shadow-indigo-500/10`): an eyebrow, a panel heading, one or two sentences, the primary button
- **Use when**: brand home, always, as the screen's one raised panel.
- **Not when**: anywhere a filled button already exists on the screen.
- **Usage**: the heading is the action ("Review your Q4 draft").
- **States**: one per journey state.
- **Instances**: not surveyed yet
- **Set by**: human, direction round 2026-11-06

### Data table

- **Family**: tables
- **Canonical**: none yet
- **Status**: pending
- **Signature**: inside a flat section; header cells `text-xs font-semibold text-gray-500`, body cells `text-sm py-3 px-4`
- **Use when**: any list of like items with columns.
- **Not when**: two to five items with one action each.
- **Usage**: one table per screen, filtered by chips. Wider than the screen, it scrolls inside its
  own `overflow-x-auto`.
- **States**: loaded, loading skeleton, empty, filtered to nothing, error.
- **Instances**: not surveyed yet
- **Set by**: human, direction round 2026-11-06

### Empty state

- **Family**: empty and state panels
- **Canonical**: `components/states/EmptyState.tsx` `EmptyState`
- **Status**: reference
- **Signature**: centred in a flat section: a 40px icon in `text-gray-400`, a benefit headline, the primary button
- **Use when**: a list or table with nothing in it yet.
- **Not when**: a filter that matches nothing.
- **Usage**: no ghosted fake rows behind it.
- **States**: first use; no access.
- **Instances**: not surveyed yet
- **Set by**: human, direction round 2026-11-06

## Page layouts

### Brand home

1. Page header: the brand's name as the title.
2. Next-step panel.

## Words

- You **apply** a price update. The saved version that isn't live yet is a **draft**.
