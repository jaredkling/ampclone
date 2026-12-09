import crypto from 'node:crypto';
import { execRemote, writeFiles } from './vm/ssh.js';
import { shellQuote } from './util.js';

const ASSET_DIR = '/home/agent/.klamp/artifact';

export const ARTIFACT_CSS = String.raw`
:root {
  color-scheme: light dark;
  --klamp-bg: #f6f3ec;
  --klamp-panel: #fffdf8;
  --klamp-text: #20242a;
  --klamp-muted: #6d7480;
  --klamp-border: #e3ddd1;
  --klamp-accent: #e2673c;
  --klamp-accent-soft: #fcece5;
  --klamp-code-bg: #f1ece2;
  --klamp-good: #2f7d4f;
  --klamp-warn: #b42318;
  --klamp-radius: 14px;
  --klamp-shadow: 0 14px 40px rgba(32, 36, 42, 0.08);
  --klamp-sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --klamp-serif: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
  --klamp-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --klamp-bg: #111317;
    --klamp-panel: #171a20;
    --klamp-text: #e8e6e1;
    --klamp-muted: #9aa1ab;
    --klamp-border: #2a2e36;
    --klamp-accent: #ff8a5c;
    --klamp-accent-soft: #3a2119;
    --klamp-code-bg: #0d0f13;
    --klamp-good: #7fd6a5;
    --klamp-warn: #ff8a80;
    --klamp-shadow: 0 14px 40px rgba(0, 0, 0, 0.35);
  }
}
* { box-sizing: border-box; }
html { background: var(--klamp-bg); }
body {
  margin: 0;
  color: var(--klamp-text);
  background: var(--klamp-bg);
  font: 16px/1.65 var(--klamp-sans);
  -webkit-font-smoothing: antialiased;
}
a { color: var(--klamp-accent); }
.klamp-artifact { max-width: 980px; margin: 0 auto; padding: 56px 28px 72px; }
.klamp-artifact-header { border-bottom: 1px solid var(--klamp-border); padding-bottom: 28px; margin-bottom: 34px; }
.klamp-kicker {
  margin: 0 0 14px;
  color: var(--klamp-accent);
  font: 600 11px/1 var(--klamp-mono);
  letter-spacing: 0.14em;
  text-transform: uppercase;
}
.klamp-artifact h1 {
  margin: 0;
  font: 600 clamp(34px, 5vw, 56px)/1.02 var(--klamp-serif);
  letter-spacing: -0.02em;
}
.klamp-lede { max-width: 68ch; margin: 16px 0 0; color: var(--klamp-muted); font-size: 18px; }
.klamp-section { margin: 38px 0; }
.klamp-section > h2 {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 16px;
  color: var(--klamp-muted);
  font: 600 12px/1.2 var(--klamp-mono);
  letter-spacing: 0.12em;
  text-transform: uppercase;
}
.klamp-section > h2::before {
  content: "";
  width: 7px;
  height: 7px;
  border-radius: 2px;
  background: var(--klamp-accent);
  transform: rotate(45deg);
}
.klamp-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; }
.klamp-card {
  padding: 20px;
  border: 1px solid var(--klamp-border);
  border-radius: var(--klamp-radius);
  background: var(--klamp-panel);
  box-shadow: var(--klamp-shadow);
}
.klamp-card h3 { margin: 0 0 6px; font-size: 16px; }
.klamp-card p { margin: 0; color: var(--klamp-muted); font-size: 14px; }
.klamp-callout {
  padding: 16px 20px;
  border-left: 3px solid var(--klamp-accent);
  border-radius: 0 var(--klamp-radius) var(--klamp-radius) 0;
  background: var(--klamp-accent-soft);
}
.klamp-callout p { margin: 0; }
.klamp-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--klamp-accent-soft);
  color: var(--klamp-accent);
  font: 600 11px/1 var(--klamp-mono);
  letter-spacing: 0.04em;
}
.klamp-badge.good { background: rgba(47, 125, 79, 0.12); color: var(--klamp-good); }
.klamp-badge.warn { background: rgba(180, 35, 24, 0.12); color: var(--klamp-warn); }
.klamp-table { width: 100%; border-collapse: collapse; font-size: 14px; }
.klamp-table th, .klamp-table td { padding: 10px 12px; border-bottom: 1px solid var(--klamp-border); text-align: left; }
.klamp-table th { color: var(--klamp-muted); font: 600 11px/1.2 var(--klamp-mono); letter-spacing: 0.08em; text-transform: uppercase; }
.klamp-code {
  overflow: auto;
  padding: 16px 18px;
  border: 1px solid var(--klamp-border);
  border-radius: 10px;
  background: var(--klamp-code-bg);
  font: 13px/1.55 var(--klamp-mono);
  white-space: pre;
}
code { padding: 1px 5px; border-radius: 5px; background: var(--klamp-code-bg); font: 0.92em var(--klamp-mono); }
pre code { padding: 0; background: none; }
.klamp-button {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 9px 14px;
  border: 1px solid var(--klamp-border);
  border-radius: 9px;
  background: var(--klamp-panel);
  color: var(--klamp-text);
  font: 600 13px/1 var(--klamp-sans);
  text-decoration: none;
  cursor: pointer;
}
.klamp-button.primary { border-color: var(--klamp-accent); background: var(--klamp-accent); color: #1c0d05; }
.klamp-steps { display: grid; gap: 12px; counter-reset: step; }
.klamp-step { position: relative; padding-left: 42px; counter-increment: step; }
.klamp-step::before {
  content: counter(step);
  position: absolute;
  left: 0;
  top: 0;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--klamp-accent-soft);
  color: var(--klamp-accent);
  font: 600 12px/1 var(--klamp-mono);
}
.klamp-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; }
.klamp-kpi { padding: 14px 16px; border: 1px solid var(--klamp-border); border-radius: 12px; background: var(--klamp-panel); }
.klamp-kpi strong { display: block; font-size: 26px; line-height: 1.1; }
.klamp-kpi span { color: var(--klamp-muted); font-size: 12px; }
.klamp-footer {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 52px;
  padding-top: 18px;
  border-top: 1px solid var(--klamp-border);
  color: var(--klamp-muted);
  font: 12px/1.5 var(--klamp-mono);
}
@media (max-width: 640px) {
  .klamp-artifact { padding: 36px 18px 56px; }
  .klamp-artifact h1 { font-size: 38px; }
}
@media print {
  html, body { background: #fff; color: #000; }
  .klamp-artifact { max-width: none; padding: 0; }
  .klamp-card, .klamp-kpi { box-shadow: none; }
}
`;

export const ARTIFACT_TEMPLATE = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Artifact title</title>
  <style>
__AMP_CSS__
  </style>
</head>
<body>
  <main class="klamp-artifact">
    <header class="klamp-artifact-header">
      <p class="klamp-kicker">Klamp · plan</p>
      <h1>Artifact title</h1>
      <p class="klamp-lede">One sentence that tells the reader what this document is and why it exists.</p>
    </header>

    <section class="klamp-section">
      <h2>Summary</h2>
      <div class="klamp-grid">
        <article class="klamp-card">
          <h3>Key point</h3>
          <p>Supporting detail in a compact, readable card.</p>
        </article>
        <article class="klamp-card">
          <h3>Another point</h3>
          <p>Keep cards short and scannable.</p>
        </article>
      </div>
    </section>

    <section class="klamp-section">
      <h2>Details</h2>
      <p>Replace this with the real content. Use paragraphs, lists, tables, and callouts.</p>
      <div class="klamp-callout"><p>Use a klamp-callout for the one thing the reader should not miss.</p></div>
    </section>

    <footer class="klamp-footer">
      <span>Generated by Klamp</span>
      <span>Replace with a short footer note</span>
    </footer>
  </main>
</body>
</html>
`.replace('__AMP_CSS__', ARTIFACT_CSS);

const ARTIFACT_README = String.raw`# Klamp artifact template

Start from \`template.html\` for plans, documentation, reports, and interactive
demos so artifacts share a consistent visual language.

- Copy the template, replace the title and content.
- Keep the inline \`<style>\` block, or inline \`klamp-artifact.css\` if you start from scratch.
- Use the \`.klamp-*\` classes: \`.klamp-section\`, \`.klamp-grid\`, \`.klamp-card\`,
  \`.klamp-callout\`, \`.klamp-kpis\`, \`.klamp-kpi\`, \`.klamp-steps\`, \`.klamp-step\`,
  \`.klamp-table\`, \`.klamp-code\`, \`.klamp-badge\`, \`.klamp-button\`, \`.klamp-footer\`.
- Keep the document self-contained. Inline images/fonts as \`data:\` URIs;
  relative asset paths will not resolve in the artifact viewer.
- Publish the finished \`.html\` file with \`publish_artifact\`. Republishing the
  same name creates a new version and keeps old versions downloadable.
`;

const VERSION = crypto
  .createHash('sha256')
  .update(ARTIFACT_CSS)
  .update(ARTIFACT_TEMPLATE)
  .update(ARTIFACT_README)
  .digest('hex')
  .slice(0, 16);

export async function installAgentAssets(sshPort: number): Promise<void> {
  const current = await execRemote(
    sshPort,
    `cat ${shellQuote(`${ASSET_DIR}/VERSION`)} 2>/dev/null || true`,
    { cwd: '/home/agent', timeoutSeconds: 15, maxOutput: 2000 },
  );
  if (current.stdout.trim() === VERSION) return;

  await writeFiles(sshPort, [
    { path: `${ASSET_DIR}/klamp-artifact.css`, content: ARTIFACT_CSS },
    { path: `${ASSET_DIR}/template.html`, content: ARTIFACT_TEMPLATE },
    { path: `${ASSET_DIR}/README.md`, content: ARTIFACT_README },
    { path: `${ASSET_DIR}/VERSION`, content: `${VERSION}\n` },
  ]);
}
