# Design System

## Theme

Light operational workspace designed for daytime use on desktop, with responsive support for tablets and phones. Use a restrained palette with warm neutral surfaces and one green-blue action color.

## Colors

- Canvas: `oklch(0.975 0.006 95)`
- Surface: `oklch(0.995 0.003 95)`
- Text: `oklch(0.25 0.018 230)`
- Muted text: `oklch(0.5 0.018 230)`
- Border: `oklch(0.88 0.01 220)`
- Primary: `oklch(0.49 0.105 183)`
- Success: `oklch(0.53 0.12 150)`
- Warning: `oklch(0.67 0.13 75)`
- Danger: `oklch(0.54 0.16 28)`

## Typography

Use the native system sans-serif stack. Body text is 14px with 1.5 line height. Page titles are 24px, section titles 18px, compact labels 12px. Do not use fluid font sizes.

## Layout

Use a stable left navigation on desktop and horizontal navigation on narrow screens. Content uses full-width operational tables and focused form columns. Avoid nested cards and decorative sections.

## Components

Buttons and inputs use 6px radii. Every form control includes a visible label, focus state, error message, disabled state, and loading state. Use segmented controls for mode selection, checkboxes for scoring criteria, and status pills only for execution state.

## Motion

Use 180ms ease-out transitions for selection and panel changes. Respect `prefers-reduced-motion`. No decorative animation.
