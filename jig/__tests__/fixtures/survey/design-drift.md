# Design drift

Surveyed at: {{SHA}}

| Rank | Pattern | Variants | Instances | Evidence | Proposal |
| --- | --- | --- | --- | --- | --- |
| 1 | Data table | 2 | 2 (2 routes) | app/products/page.tsx:4 "<table className="w-full">"<br>app/orders/page.tsx:5 "<table className="min-w-full">" | Build the data table |
| 2 | Primary button | 2 | 2 (1 route) | app/products/page.tsx:5 "bg-blue-600 px-3"<br>app/products/page.tsx:6 "bg-blue-600 px-4" | Use indigo |
| 3 | Quiet link | 0 | 0 (0 routes) | — | — |

## Uncovered patterns

| Pattern | Family | Instances | Evidence | Proposal |
| --- | --- | --- | --- | --- |
| Stat card | cards and panels | 1 (1 route) | app/orders/page.tsx:4 "rounded-lg shadow-sm" | Fold into the summary strip |

## Token gaps

| Token | Instances | Evidence | Proposal |
| --- | --- | --- | --- |
| Page width | 1 (1 route) | app/orders/page.tsx:3 "max-w-7xl" | Use the page container |

## Recipes

| Pattern | Recipe | Excludes |
| --- | --- | --- |
| Data table | every `<table` in app and components | mockups |
| Primary button | a filled `bg-*-600` button | — |
| Quiet link | a text-only link styled as an action | links inside a sentence |
| Stat card | a bordered box holding one figure | — |
