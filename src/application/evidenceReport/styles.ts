export const reportStyles = `
:root {
  color-scheme: light;
  --paper:#f4f5f1; --surface:#fff; --text:#182c2a; --quiet:#516462;
  --line:#d5ddda; --accent:#006955; --wash:#e2f4eb;
  font: 16px/1.5 system-ui, sans-serif;
}
@media screen {
  :root.dark {
    color-scheme:dark;
    --paper:#101918; --surface:#172422; --text:#edf6f0; --quiet:#b0c4bf;
    --line:#344a46; --accent:#80ebc4; --wash:#1d4037;
  }
}
* { box-sizing:border-box }
[hidden] { display:none }
body { margin:0; background:var(--paper); color:var(--text) }
main, header { width:min(92%, 1200px); margin:auto }
header, header strong, nav, .pages, .filters { display:flex; align-items:center; gap:10px }
header { padding:20px 0; border-bottom:1px solid var(--line) }
header strong { color:var(--accent); letter-spacing:.09em; font-size:1.15rem }
header span { border-left:1px solid var(--line); padding-left:12px }
header button { margin-left:auto }
h1, h2 { letter-spacing:-.035em; line-height:1.15 }
h1 { font-size:clamp(1.9rem, 4vw, 2.6rem); margin:28px 0 6px }
h2 { margin:12px 0 24px }
p, header span, footer, .pages, .field span { color:var(--quiet); font-size:.9rem }
p { margin:0 0 20px }
footer { padding:18px 0 }
button, input, select {
  min-width:0; color:inherit; background:var(--surface); padding:9px 13px;
  border:1px solid var(--line); border-radius:7px; font:inherit; font-size:.9rem;
}
button, select, summary { cursor:pointer }
button, summary { font-weight:600 }
button:disabled { cursor:default; opacity:.45 }
button:enabled:hover, button[aria-pressed=true], .badge, .row[aria-current] {
  color:var(--accent); background:var(--wash);
}
:focus-visible { outline:3px solid var(--accent); outline-offset:-3px }
nav { border-bottom:1px solid var(--line); gap:0 }
nav button, nav button[aria-pressed=true] {
  border:0; border-bottom:3px solid transparent; border-radius:0; background:none;
}
nav button[aria-pressed=true] { border-color:var(--accent) }
nav b { font:normal .84rem monospace; padding-left:5px }
.filters { margin:18px 0 }
input { flex:1 }
select { max-width:26% }
.workspace { display:grid; grid-template-columns:minmax(0, 1fr) minmax(0, 2fr); gap:18px; align-items:start }
.panel { border:1px solid var(--line); border-radius:12px; background:var(--surface); overflow:hidden }
.pages { padding:12px 16px; font-variant-numeric:tabular-nums }
.pages span { margin-right:auto }
.pages button { padding:4px 10px; font-size:1rem }
#list { max-height:65vh; overflow:auto }
.row { width:100%; text-align:left; border:0; border-top:1px solid var(--line); border-radius:0; padding:14px 18px }
.row[aria-current] { box-shadow:inset 4px 0 var(--accent) }
.row > * { display:block; overflow:hidden; white-space:pre; text-overflow:ellipsis }
.row strong { margin:4px 0; font-size:1rem }
small, .badge, h3 { color:var(--accent); font-size:.72rem; text-transform:uppercase; letter-spacing:.08em; font-weight:700 }
.badge { display:table; padding:4px 10px; border-radius:5px; margin-top:8px }
article { padding:clamp(16px, 3vw, 32px); overflow-wrap:anywhere }
h2, bdi, .jump { white-space:pre-wrap; unicode-bidi:plaintext }
.field { display:grid; grid-template-columns:8rem minmax(0, 1fr); margin:8px 0 }
code, pre, bdi { font: .83rem/1.55 ui-monospace, monospace }
code { display:block; color:var(--quiet) }
details, .links { border-top:1px solid var(--line); margin-top:14px }
summary { padding-top:14px }
pre { white-space:pre-wrap; padding:16px; background:var(--paper); border-radius:8px; max-height:45vh; overflow:auto }
.links { padding-left:16px; border-left:2px solid var(--line) }
.links > * { margin:12px 0 0 }
.links > :is(.jump, code) { position:relative }
.links > :is(.jump, code)::before {
  content:""; position:absolute; top:50%; left:-17px; width:16px; border-top:2px solid var(--line);
}
.jump { text-align:left; width:100% }
@media (max-width:760px) {
  .workspace { grid-template-columns:minmax(0,1fr) }
  .filters { flex-wrap:wrap }
  input { flex-basis:100% }
  select { flex:1; max-width:none }
  #list { max-height:32vh }
  .field { grid-template-columns:1fr }
}
@media print {
  header button, nav, .filters, .workspace > section, article > button { display:none }
  .workspace { display:block }
  article, pre { max-height:none; overflow:visible; border:0; padding:0 }
}
`;
