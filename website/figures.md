# REA website figures

> A good website is like a good paper: easy to follow, clear and concise, with a clean, refined presentation.
>
> — N0zoM1z0

Use [style-guide.md](style-guide.md#make-figures-explain-a-relationship) when adding
or revising a figure. The prompts below are historical layout references; use
the current SVG source for published labels.

The published diagrams are SVG source assets:

- `public/assets/figures/rea-investigation-flow.svg` — 1774 × 887 viewBox.
- `public/assets/figures/dx-ball-sound-pan-investigation.svg` — 1774 × 887 viewBox.
- `public/assets/figures/th04-bullet-ring.svg` — 1000 × 520 viewBox.
- `public/assets/figures/analyst-thinking.svg` — 160 × 120 viewBox.

Two original layout references were generated with the built-in image generation
tool and reviewed visually. Their prompts are retained below. The final SVGs
preserve the white background, charcoal/slate/blue palette and layout while
using REA as the reader-facing subject. Provider details remain in configuration
guides and the evidence provenance document. The SVGs keep text sharp when
zoomed and can be maintained without committing raster binaries.

The REA figure shows the agent's question, inspection through REA, evidence and
follow-up work. The DX-Ball figure shows the ordered input/arithmetic evidence,
the maintained C and separate execution/compiler checks. Recorded tool requests,
instruction excerpts and decoded byte reads appear as HTML text in the case
study; source reconstruction is the agent's work informed by REA results.

## TH04 figure

The TH04 figure is drawn directly as SVG from the byte-angle formula. It uses
16 bullets, zero template rotation and illustrative player direction 40, with
clockwise screen coordinates. The HTML overview separates REA's original-code
inspection from the reconstruction project's C++ and compiler replay. No
image generation or game screenshot is used for this mathematical figure.

## Review

Check spelling, arithmetic order, arrow directions and the separate verification
branches when changing these figures. Match progress claims to the pinned
reconstruction checkpoint. Validate the SVG as XML and inspect its browser
rendering at desktop and mobile widths.

## Sharing preview

The default preview uses the pixel wordmark, disassembly, decompiled function,
hex dump and agent workflow panels from `artwork/rea-social-preview.png`, a
1200 × 630 source. Sharing sites cache previews by URL, so publish a replaced
default preview under a new file name in `assets/`.
The Aegis card uses the demo’s 59-second input, block 1 and code 287082.
The environment card depicts the guide’s example task and its folder-state
check. Other previews reuse their guide or case-study figures. Inspect the
generated PNGs at feed width before publishing.

## RL environment workflow

The RL environment guide uses the shared semantic HTML flow: record a test app,
build tools and local data with REA, then run the exported environment with
AgentEnv. Labels distinguish environment building from task grading and training.
The homepage links to the same guide and the announcement video. Source and
verification scope are in [evidence/rl-environments.md](evidence/rl-environments.md).

## README showcases

`docs/assets/rea-showcases.svg` and `docs/assets/rea-showcases-dark.svg` redraw
the three showcase illustrations as flat SVG, one file per colour scheme. Every
README edition picks one with a `<picture>` element and a
`prefers-color-scheme: dark` source, as the star-history chart does. Keep the
two files the same shape when you change one.

## Beginner homepage and dinosaur reconstruction

The manual/agent comparison and Calculator percentage controls are semantic
HTML. Calculator's assembly comes from a real installed model DLL; the named
calculation is a readable summary crosschecked against Microsoft's public source. See
[evidence/calculator-and-dino.md](evidence/calculator-and-dino.md).

The introduction pairs selected Calculator instructions with three selectable
analyst thoughts: decode operator branches, trace arithmetic calls, then name
the percentage rule. The small analyst illustration is authored SVG; the
thought bubbles, findings and labels are selectable HTML. The thoughts
illustrate the analysis rather than reproduce a recorded conversation. The
agent side asks the same question and separates REA's evidence from the
agent's explanation. Keep those roles and the instruction highlights aligned
when changing a step.

The homepage explains reverse engineering before the worked examples. Each
example opens with its goal and reason for inspecting the program. A selected
highlight marks the intended result; the “REA returned” block identifies the
evidence. The flows label REA's inspection and the agent's interpretation or
reconstruction explicitly. Preserve this context when moving a demo.

The dinosaur sequence uses an HTML flow: inspect the loaded script, rebuild the
speed rule, then change and play. Its canvas mini-game and static SVG fallback
are authored code, without generated images or copied game sprites. The game
imports the recovered rule from `public/assets/dino-speed.js`; other mechanics
are new teaching code. Check that the fallback is visible with JavaScript
disabled and hidden when the playable canvas loads. Keep the speed settings,
source excerpt, reconstruction and original-result table consistent.

## Aegis login-code figure

The Aegis overview and adjustable-clock figure are semantic HTML. The clock
diagram shows seconds, the 30-second block and the resulting six-digit code,
using the public RFC 6238 test key. It retains a static 59-second example when
JavaScript is disabled. The three code selections connect each operation to the
APK's selected Java and an explanatory summary.

[evidence/aegis-login-code.md](evidence/aegis-login-code.md) records the inspected
APK, methods, source attribution and reconstruction checks. Keep the block
formula, default settings, slider outputs and reference cases consistent.

## Touhou reconstruction essay

The essay opens with a takeaway and a flywheel explaining how experience
compounds. The figure uses selectable HTML labels and inline SVG connectors:
an autonomous agent proposes an experiment, an oracle tests it against a
reference, and code, evidence, checks and lessons remain in the repository.
A dashed mismatch branch returns to the agent for revision. The repository
supplies a better starting point for the next investigation; TH08 → TH095 →
TH04 illustrates knowledge carried between projects. Human direction names
the goal and acceptance criteria above the cycle.

The caption connects reuse with improving the checks themselves. The TH08
floating-literal case in the essay explains why a passing result can need
reexamination when an oracle's blind spot is discovered. Preserve that link
between the figure's ideal loop and the infrastructure lessons in the prose.

The shared stylesheet positions the labels and gives narrow screens separate
connector geometry. Keep the arrows clear of the text and retain the same
meaning at every width. This is an explanatory model, with no measured speed
or productivity multiplier. Project dates and the attributed README excerpt
support the narrative; detailed milestone references are available in a native
disclosure. Their provenance is documented in
[evidence/touhou-reconstruction-method.md](evidence/touhou-reconstruction-method.md).

## CTF masked-squares figure

`public/assets/figures/ctf-mask-equation.svg` explains the seventh check in
DownUnderCTF 2023's masked-squares flag checker. The original encoded mask is
`-21, +1, -14, 0`: expand it to 36 cells, highlight zero-based cell 21 and
compare its code with the recorded target 55 (`7`). Labels and selected cells
come from the fresh REA byte reads documented in
[evidence/ctf-masked-squares.md](evidence/ctf-masked-squares.md).

The diagram is maintained as SVG source using the shared blue/gray palette.
It illustrates one equation; the downloadable Python solver uses all 26.
Keep code selectable in HTML and use the existing scrollable figure viewport
on smaller screens.
