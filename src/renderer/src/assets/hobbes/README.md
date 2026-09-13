# Hobbes portraits

Author-supplied artwork, added 2026-09-13. Original PNGs are preserved in `original/` in the supplied order:

1. `writing.png` — taking notes, maintaining Memory, preparing a response/report.
2. `reading.png` — reading manuscript, annotations or Memory.
3. `thinking.png` — reasoning, waiting for the model or organizing context.
4. `sleeping.png` — idle, cruising off, or completed work.

The four 512×512 display PNGs keep only the original dark line art as alpha, removing the baked-in checkerboard and allowing the sidebar paper color to show through. They were made with Pillow: grayscale intensity `v` maps to alpha `round(255 * clamp((205-v)/170, 0, 1))`, then the black RGBA image is resized with Lanczos. The originals are not imported into the renderer bundle.

Pose changes use structured Runtime activity and application busy state, never analysis of generated prose or a timed animation.
