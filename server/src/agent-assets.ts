import crypto from 'node:crypto';
import { execRemote, writeFiles } from './vm/ssh.js';
import { shellQuote } from './util.js';

const ASSET_DIR = '/home/agent/.amp/artifact';

export const ARTIFACT_CSS = String.raw`
:root {
  color-scheme: light dark;
  --amp-bg: #f6f3ec;
  --amp-panel: #fffdf8;
  --amp-text: #20242a;
  --amp-muted: #6d7480;
  --amp-border: #e3ddd1;
  --amp-accent: #e2673c;
  --amp-accent-soft: #fcece5;
  --amp-code-bg: #f1ece2;
  --amp-good: #2f7d4f;
  --amp-warn: #b42318;
  --amp-radius: 14px;
  --amp-shadow: 0 14px 40px rgba(32, 36, 42, 0.08);
  --amp-sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --amp-serif: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
  --amp-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --amp-bg: #111317;
    --amp-panel: #171a20;
    --amp-text: #e8e6e1;
    --amp-muted: #9aa1ab;
    --amp-border: #2a2e36;
    --amp-accent: #ff8a5c;
    --amp-accent-soft: #3a2119;
    --amp-code-bg: #0d0f13;
    --amp-good: #7fd6a5;
    --amp-warn: #ff8a80;
    --amp-shadow: 0 14px 40px rgba(0, 0, 0, 0.35);
  }
}
* { box-sizing: border-box; }
html { background: var(--amp-bg); }
body {
  margin: 0;
  color: var(--amp-text);
  background: var(--amp-bg);
  font: 16px/1.65 var(--amp-sans);
  -webkit-font-smoothing: antialiased;
}
a { color: var(--amp-accent); }
.amp-artifact { max-width: 980px; margin: 0 auto; padding: 56px 28px 72px; }
.amp-artifact-header { border-bottom: 1px solid var(--amp-border); padding-bottom: 28px; margin-bottom: 34px; }
.amp-kicker {
  margin: 0 0 14px;
  color: var(--amp-accent);
  font: 600 11px/1 var(--amp-mono);
  letter-spacing: 0.14em;
  text-transform: uppercase;
}
.amp-artifact h1 {
  margin: 0;
  font: 600 clamp(34px, 5vw, 56px)/1.02 var(--amp-serif);
  letter-spacing: -0.02em;
}
.amp-lede { max-width: 68ch; margin: 16px 0 0; color: var(--amp-muted); font-size: 18px; }
.amp-section { margin: 38px 0; }
.amp-section > h2 {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 16px;
  color: var(--amp-muted);
  font: 600 12px/1.2 var(--amp-mono);
  letter-spacing: 0.12em;
  text-transform: uppercase;
}
.amp-section > h2::before {
  content: "";
  width: 7px;
  height: 7px;
  border-radius: 2px;
  background: var(--amp-accent);
  transform: rotate(45deg);
}
.amp-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; }
.amp-card {
  padding: 20px;
  border: 1px solid var(--amp-border);
  border-radius: var(--amp-radius);
  background: var(--amp-panel);
  box-shadow: var(--amp-shadow);
}
.amp-card h3 { margin: 0 0 6px; font-size: 16px; }
.amp-card p { margin: 0; color: var(--amp-muted); font-size: 14px; }
.amp-callout {
  padding: 16px 20px;
  border-left: 3px solid var(--amp-accent);
  border-radius: 0 var(--amp-radius) var(--amp-radius) 0;
  background: var(--amp-accent-soft);
}
.amp-callout p { margin: 0; }
.amp-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--amp-accent-soft);
  color: var(--amp-accent);
  font: 600 11px/1 var(--amp-mono);
  letter-spacing: 0.04em;
}
.amp-badge.good { background: rgba(47, 125, 79, 0.12); color: var(--amp-good); }
.amp-badge.warn { background: rgba(180, 35, 24, 0.12); color: var(--amp-warn); }
.amp-table { width: 100%; border-collapse: collapse; font-size: 14px; }
.amp-table th, .amp-table td { padding: 10px 12px; border-bottom: 1px solid var(--amp-border); text-align: left; }
.amp-table th { color: var(--amp-muted); font: 600 11px/1.2 var(--amp-mono); letter-spacing: 0.08em; text-transform: uppercase; }
.amp-code {
  overflow: auto;
  padding: 16px 18px;
  border: 1px solid var(--amp-border);
  border-radius: 10px;
  background: var(--amp-code-bg);
  font: 13px/1.55 var(--amp-mono);
  white-space: pre;
}
code { padding: 1px 5px; border-radius: 5px; background: var(--amp-code-bg); font: 0.92em var(--amp-mono); }
pre code { padding: 0; background: none; }
.amp-button {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 9px 14px;
  border: 1px solid var(--amp-border);
  border-radius: 9px;
  background: var(--amp-panel);
  color: var(--amp-text);
  font: 600 13px/1 var(--amp-sans);
  text-decoration: none;
  cursor: pointer;
}
.amp-button.primary { border-color: var(--amp-accent); background: var(--amp-accent); color: #1c0d05; }
.amp-steps { display: grid; gap: 12px; counter-reset: step; }
.amp-step { position: relative; padding-left: 42px; counter-increment: step; }
.amp-step::before {
  content: counter(step);
  position: absolute;
  left: 0;
  top: 0;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--amp-accent-soft);
  color: var(--amp-accent);
  font: 600 12px/1 var(--amp-mono);
}
.amp-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; }
.amp-kpi { padding: 14px 16px; border: 1px solid var(--amp-border); border-radius: 12px; background: var(--amp-panel); }
.amp-kpi strong { display: block; font-size: 26px; line-height: 1.1; }
.amp-kpi span { color: var(--amp-muted); font-size: 12px; }
.amp-footer {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 52px;
  padding-top: 18px;
  border-top: 1px solid var(--amp-border);
  color: var(--amp-muted);
  font: 12px/1.5 var(--amp-mono);
}
@media (max-width: 640px) {
  .amp-artifact { padding: 36px 18px 56px; }
  .amp-artifact h1 { font-size: 38px; }
}
@media print {
  html, body { background: #fff; color: #000; }
  .amp-artifact { max-width: none; padding: 0; }
  .amp-card, .amp-kpi { box-shadow: none; }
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
  <main class="amp-artifact">
    <header class="amp-artifact-header">
      <p class="amp-kicker">Ampclone · plan</p>
      <h1>Artifact title</h1>
      <p class="amp-lede">One sentence that tells the reader what this document is and why it exists.</p>
    </header>

    <section class="amp-section">
      <h2>Summary</h2>
      <div class="amp-grid">
        <article class="amp-card">
          <h3>Key point</h3>
          <p>Supporting detail in a compact, readable card.</p>
        </article>
        <article class="amp-card">
          <h3>Another point</h3>
          <p>Keep cards short and scannable.</p>
        </article>
      </div>
    </section>

    <section class="amp-section">
      <h2>Details</h2>
      <p>Replace this with the real content. Use paragraphs, lists, tables, and callouts.</p>
      <div class="amp-callout"><p>Use an amp-callout for the one thing the reader should not miss.</p></div>
    </section>

    <footer class="amp-footer">
      <span>Generated by Ampclone</span>
      <span>Replace with a short footer note</span>
    </footer>
  </main>
</body>
</html>
`.replace('__AMP_CSS__', ARTIFACT_CSS);

const ARTIFACT_README = String.raw`# Ampclone artifact template

Start from \`template.html\` for plans, documentation, reports, and interactive
demos so artifacts share a consistent visual language.

- Copy the template, replace the title and content.
- Keep the inline \`<style>\` block, or inline \`amp-artifact.css\` if you start from scratch.
- Use the \`.amp-*\` classes: \`.amp-section\`, \`.amp-grid\`, \`.amp-card\`,
  \`.amp-callout\`, \`.amp-kpis\`, \`.amp-kpi\`, \`.amp-steps\`, \`.amp-step\`,
  \`.amp-table\`, \`.amp-code\`, \`.amp-badge\`, \`.amp-button\`, \`.amp-footer\`.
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
    { path: `${ASSET_DIR}/amp-artifact.css`, content: ARTIFACT_CSS },
    { path: `${ASSET_DIR}/template.html`, content: ARTIFACT_TEMPLATE },
    { path: `${ASSET_DIR}/README.md`, content: ARTIFACT_README },
    { path: `${ASSET_DIR}/VERSION`, content: `${VERSION}\n` },
  ]);
}
