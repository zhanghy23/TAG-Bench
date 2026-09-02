# Final Replay Visual Quality Rubric v2

Score the submitted gameplay replay independently of target pass/fail decisions. Use only
visible evidence from the entire replay. Score each dimension with any integer from `0` to
`50`, choosing the value that best matches the observed quality. Do not quantize scores to
multiples of 10 or round them to fixed bands. The total is the sum of the two dimensions and
therefore ranges from 0 to 100.

Judge an intentional minimalist, pixel-art, low-poly, or retro style on its own coherence
and execution. Do not penalize a style merely because it is not realistic. When explicit
visual requirements or a reference style are supplied, treat fidelity to them as part of
the rendering-style dimension.

## Technical presentation and visual integrity (maximum 50)

Judge whether the rendered image is technically clean, stable, and readable. Look for visible
clipping or geometry intersection, z-fighting, broken depth/layering, missing or corrupted
assets, unintended blank/transparent regions, obvious render artifacts, cropped or overlapping
UI, illegible text, unstable layout, flicker, animation judder, and visibly poor motion
fluidity. Do not score hidden implementation quality or whether gameplay requirements passed.

A score near 50 means the replay stays clean and stable with no meaningful visible defect. A
score near 0 means the image is persistently broken, unreadable, or dominated by severe visual
bugs. For every intermediate integer, weigh the severity, frequency, duration, affected screen
area, and impact on gameplay readability of the defects actually visible in the replay.

## Rendering style and aesthetic execution (maximum 50)

Judge how well the game realizes its intended visual requirements and whether it has a coherent,
appealing, and expressive presentation. Consider art-direction consistency, composition and
visual hierarchy, color and typography, asset consistency, animation and effects, feedback and
readability, genre fit, polish, distinctiveness, and fidelity to explicit visual/style
requirements when provided.

A score near 50 means the intended look is fulfilled exceptionally well with strong coherence,
polish, and artistic expression. A score near 0 means there is little usable visual direction,
the presentation is severely incoherent, or it fundamentally misses explicit visual
requirements. Use every intermediate integer to reflect the precise degree of requirement
fidelity, coherence, craft, polish, and visual personality shown in the replay.

For each dimension, cite concise visible evidence supporting the exact score. Do not infer
source-code quality, hidden state, or implementation technique, and do not use target pass/fail
counts as a scoring shortcut.
