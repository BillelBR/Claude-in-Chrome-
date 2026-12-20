// Turns what the extension sends back into plain text for Claude.

const box = (b) => (b ? `@${b[0]},${b[1]} ${b[2]}×${b[3]}` : "");
const short = (u, n = 80) => (u.length > n ? u.slice(0, n) + "…" : u);

export function formatSnapshot(r, tabId) {
  const out = [];
  let last = null;
  for (const e of r.elements) {
    const key = `${e.frame}|${e.region}`;
    if (key !== last) {
      const f = e.frame ? r.frames.find((x) => x.index === e.frame) : null;
      out.push(`\n## ${e.region}${f ? ` · inside iframe ${f.index} (${short(f.url, 60)})` : ""}`);
      last = key;
    }
    const bits = [`[${e.ref}] ${e.role}`];
    if (e.name) bits.push(JSON.stringify(e.name));
    if (e.type && e.type !== "text") bits.push(`type=${e.type}`);
    if (e.sensitive) bits.push("sensitive (value hidden, Claude does not type here)");
    else if (e.value) bits.push(`value=${JSON.stringify(e.value)}`);
    if (e.checked != null) bits.push(e.checked ? "checked" : "unchecked");
    if (e.disabled) bits.push("disabled");
    if (e.href) bits.push(`-> ${e.href}`);
    if (e.box) bits.push(box(e.box));
    if (e.inView === false) bits.push("(off-screen)");
    out.push(bits.join(" "));
  }
  const vp = r.viewport ? ` · viewport ${r.viewport.w}×${r.viewport.h}` : "";
  const head = `Tab #${tabId}: ${r.title}\n${r.url}\nScroll: ${r.scrollY}px of ${r.scrollHeight}px${vp}\nPositions are @x,y width×height in page pixels (y counts from the top of the page).`;
  let body = `${out.length ? out.join("\n").trimStart() : "(no interactive elements)"}${r.moreElements ? `\n... ${r.moreElements} more elements not listed` : ""}`;
  body += `\n\n--- visible text ---\n${r.text}${r.textTruncated ? "\n... (text truncated)" : ""}`;
  for (const f of r.frames || []) {
    body += `\n\n--- text inside iframe ${f.index} (${short(f.url, 80)}) ---\n${f.text || "(empty)"}${f.textTruncated ? "\n... (text truncated)" : ""}`;
  }
  if (r.skippedFrames) body += `\n\n(${r.skippedFrames} frame(s) were left out: blocked sites such as payment forms, empty or non-web frames, or more than 8 frames.)`;
  return { head, body };
}

const pct = (list) => list.map((x) => `${x.value} ${x.share}%`).join(", ") || "none";

function blockLines(nodes, depth, out) {
  for (const n of nodes) {
    const bits = [`${"  ".repeat(depth)}- ${n.tag}${n.role ? ` role=${n.role}` : ""} ${box(n.rect)}  ${n.how}`];
    if (n.pinned) bits.push(n.pinned);
    if (n.bg) bits.push(`bg ${n.bg}`);
    if (n.pad) bits.push(`pad ${n.pad}`);
    if (n.gap) bits.push(`gap ${n.gap}`);
    if (n.radius) bits.push(`radius ${n.radius}`);
    if (n.shadow) bits.push("shadow");
    const c = [];
    if (n.links) c.push(`${n.links} links`);
    if (n.buttons) c.push(`${n.buttons} buttons`);
    if (n.fields) c.push(`${n.fields} fields`);
    if (n.images) c.push(`${n.images} images`);
    if (c.length) bits.push(`[${c.join(", ")}]`);
    if (n.label) bits.push(JSON.stringify(n.label));
    out.push(bits.join("  "));
    blockLines(n.kids || [], depth + 1, out);
  }
}

export function formatLayout(r, tabId) {
  const d = r.design;
  const L = [];
  L.push(`Tab #${tabId}: ${r.title}`, r.url);
  L.push(`Viewport ${r.viewport.w}×${r.viewport.h} (pixel ratio ${r.viewport.dpr}). Page ${r.page.w}×${r.page.h}. Scrolled to ${r.scroll.x},${r.scroll.y}.`);
  L.push("All rectangles are @x,y width×height in page pixels, y from the top of the page. Blocks are listed in reading order (top to bottom, left to right) and nested by containment.");
  L.push("", "## Structure");
  const blocks = [];
  blockLines(r.blocks, 0, blocks);
  L.push(...(blocks.length ? blocks : ["(no distinct blocks found)"]));
  if (r.truncated) L.push("... (more blocks not listed)");
  L.push("", "## Headings (what stands out)");
  for (const h of r.headings) L.push(`h${h.level} ${JSON.stringify(h.text)} ${box(h.rect)}  ${h.size} ${h.weight} ${h.font} ${h.color || ""}`);
  if (!r.headings.length) L.push("(none)");
  L.push("", "## Images, video, canvas, large icons");
  for (const i of r.images) L.push(`${i.kind} ${box(i.rect)}${i.alt ? ` alt=${JSON.stringify(i.alt)}` : ""}${i.src ? ` ${i.src}` : ""}`);
  if (!r.images.length) L.push("(none)");
  if (r.frames.length) {
    L.push("", "## Embedded frames (iframes)");
    for (const f of r.frames) L.push(`iframe ${box(f.rect)} ${f.src}`);
  }
  L.push("", "## Design summary");
  const media = d.media.length ? `; the rest shows ${d.media.map((m) => `${m.value} ${m.share}%`).join(", ")} (its content is not in the page's structure: look at a screenshot)` : "";
  L.push(`What is painted on screen (sampled): ${pct(d.visibleBackgrounds)}${media}`);
  L.push(`Page background: ${d.pageBackground}${d.darkScheme ? " (the browser prefers dark mode)" : ""}`);
  L.push(`Body text: ${d.bodyText.font}, ${d.bodyText.size}, line height ${d.bodyText.lineHeight}, colour ${d.bodyText.color || "?"}`);
  L.push(`Fonts (by amount of text): ${pct(d.fonts)}`);
  L.push(`Text sizes: ${pct(d.sizes)}`);
  L.push(`Font weights: ${pct(d.weights)}`);
  L.push(`Text colours: ${pct(d.textColors)}`);
  L.push(`Accent colours (buttons and links): ${pct(d.accents)}`);
  L.push(`Corner radii: ${pct(d.radii)}`);
  L.push(`Shadows: ${pct(d.shadows)}`);
  L.push(`Borders: ${pct(d.borders)}`);
  L.push(`Spacing values in px (paddings and gaps, most used first): ${d.spacing.map((x) => x.value).join(", ") || "none"}`);
  L.push("", "## Text styles (most used first: font, size, weight, line height, colour)");
  for (const t of d.textStyles) L.push(`${t.font} ${t.size}/${t.lineHeight} w${t.weight}${t.letterSpacing ? ` spacing ${t.letterSpacing}` : ""} ${t.color || ""}  e.g. ${JSON.stringify(t.sample)}`);
  return { head: L.slice(0, 3).join("\n"), body: L.slice(3).join("\n") };
}

export function formatInspect(r) {
  const L = [];
  L.push(`${r.tag}  ${box(r.rect)}  display ${r.display}${r.text ? `  text ${JSON.stringify(r.text)}` : ""}`);
  if (r.flex) L.push(`flex: ${r.flex}`);
  if (r.grid) L.push(`grid: ${r.grid}`);
  const f = r.font;
  L.push(`font: ${f.family}; ${f.size} / line ${f.lineHeight}; weight ${f.weight}${f.style !== "normal" ? " " + f.style : ""}; spacing ${f.letterSpacing}; align ${f.align}${f.transform !== "none" ? "; " + f.transform : ""}${f.decoration !== "none" ? "; " + f.decoration : ""}; colour ${f.color}`);
  L.push(`background: ${r.background.color || "none"}${r.background.image ? `; image ${r.background.image}` : ""}`);
  if (r.border) L.push(`border: ${r.border.width.join(" ")} ${r.border.style} ${r.border.color}`);
  L.push(`radius (tl tr br bl): ${r.radius.join(" ")}`);
  L.push(`padding (top right bottom left): ${r.padding.join(" ")}   margin: ${r.margin.join(" ")}`);
  if (r.shadow) L.push(`shadow: ${r.shadow}`);
  if (r.opacity != null) L.push(`opacity: ${r.opacity}`);
  if (r.overflow) L.push(`overflow: ${r.overflow}`);
  if (r.zIndex) L.push(`z-index: ${r.zIndex}`);
  if (r.transform) L.push(`transform: ${r.transform}`);
  if (r.filter) L.push(`filter: ${r.filter}`);
  L.push(`children: ${r.children}${r.childGaps ? `, ${r.childDirection}, gaps between them (px): ${r.childGaps.join(", ")}` : ""}`);
  for (const p of r.parents) L.push(`parent: ${p.tag} ${box(p.rect)} display ${p.display}${p.flex ? ` (${p.flex})` : ""}${p.grid ? ` (${p.grid})` : ""} bg ${p.background || "none"} padding ${p.padding.join(" ")}`);
  return L.join("\n");
}

export function formatColors(r) {
  const L = [];
  for (const p of r.points) L.push(`@${p.x},${p.y}  ${p.color || "(" + p.error + ")"}`);
  if (r.palette) {
    L.push(`Region ${r.region.pixels[0]}×${r.region.pixels[1]} px (${r.region.sampled} sampled). Main colours, most used first:`);
    for (const c of r.palette) L.push(`${c.color}  ${c.share}%`);
  }
  L.push("(Colours as painted on screen: anti-aliased edges blend. The screen's colour profile can shift them slightly.)");
  return L.join("\n");
}

const time = (t) => new Date(t).toLocaleTimeString();

export function formatConsole(r) {
  const L = [];
  if (r.fresh) L.push("(Watching started now. Messages the page logged before are included; later ones appear on the next call.)");
  if (!r.entries.length) L.push("No console messages.");
  for (const e of r.entries) L.push(`${time(e.t)} [${e.level}] ${e.text}${e.where ? `  (${e.where})` : ""}`);
  if (r.total > r.entries.length) L.push(`... ${r.total - r.entries.length} older messages not shown`);
  return L.join("\n");
}

export function formatNetwork(r) {
  const L = [];
  if (r.fresh) L.push("(Watching started now. Requests from this moment on are listed below; the page's earlier requests are at the end.)");
  L.push(r.requests.length ? "## Requests" : "No requests seen yet.");
  for (const q of r.requests) {
    const st = q.error ? `FAILED ${q.error}` : q.status == null ? "pending" : q.status;
    L.push(`${q.method} ${st} ${q.type || ""} ${q.url}${q.size != null ? `  ${q.size} B` : ""}${q.ms != null ? `  ${q.ms} ms` : ""}`.replace(/ +/g, " "));
  }
  if (r.total > r.requests.length) L.push(`... ${r.total - r.requests.length} older requests not shown`);
  if (r.hidden) L.push(`(${r.hidden} request(s) to blocked sites are not shown)`);
  if (r.early) {
    L.push("", "## Loaded before watching started (from the page's own performance log, no status codes)");
    for (const e of r.early) L.push(`${e.kind} ${e.url}  ${e.ms} ms${e.size ? `  ${e.size} B` : ""}`);
    if (!r.early.length) L.push("(nothing)");
  }
  return L.join("\n");
}

export function formatDownloads(r) {
  if (!r.items.length) return "No downloads yet.";
  return r.items.map((i) => {
    if (i.blocked) return `#${i.id} from ${i.host}: blocked (the Downloads power was off)`;
    const size = i.total > 0 ? `${i.bytes}/${i.total} B` : `${i.bytes} B`;
    return `#${i.id} ${i.name || "(name pending)"}  ${i.state}${i.error ? ` (${i.error})` : ""}  ${size}  from ${i.host}${i.path ? `\n    path: ${i.path}` : ""}`;
  }).join("\n");
}

export function formatFind(r, text) {
  if (!r.matches.length) return `No visible text containing ${JSON.stringify(text)}.`;
  return r.matches.map((m) => {
    const cx = Math.round(m.rect[0] + m.rect[2] / 2), cy = Math.round(m.rect[1] + m.rect[3] / 2);
    return `${JSON.stringify(m.text)} ${box(m.rect)} <${m.tag}> centre ${cx},${cy}${m.ref ? `  inside [${m.ref}] (use browser_click)` : "  not a ref element (use browser_mouse at the centre)"}${m.inView ? "" : "  (off-screen)"}`;
  }).join("\n");
}
