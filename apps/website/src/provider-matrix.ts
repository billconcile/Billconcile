import { fileURLToPath } from 'node:url';
// Renders the provider capability matrix into /providers/ at build time, from the same table the engine is tested
// against (packages/core/src/providers-matrix.ts). Nothing on that page is typed by hand.
import {
  BASES, BASIS_LABEL, BASIS_MEANING, BEHAVIORS, BEHAVIOR_LABEL, PROVIDER_MATRIX, basisCounts, type Basis, type Fact,
} from '@billconcile/core/browser';
import { LEAKAGE_MARKER, renderLeakageScenarios } from './leakage-scenarios';
import { ACCURACY_MARKER, ACCURACY_SOURCE, renderAccuracy } from './accuracy';
import { renderSamples } from './samples';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const linkOrText = (s: string) => (/^https:\/\//.test(s) ? `<a href="${esc(s)}">${esc(s.replace(/^https:\/\/(www\.)?/, ''))}</a>` : esc(s));
const chip = (b: Basis) => `<span class="basis basis-${b}">${BASIS_LABEL[b]}</span>`;

export const MARKER = '<!-- provider-matrix -->';

export function renderProviderMatrix(): string {
  const counts = basisCounts();
  const legend = `<ul class="basis-legend">${BASES.map((b) => `<li>${chip(b)} ${esc(BASIS_MEANING[b])} <small>(${counts[b]})</small></li>`).join('')}</ul>`;
  const head = `<tr><th scope="col">Behavior</th>${PROVIDER_MATRIX.map((p) => `<th scope="col"><a href="#${p.id}">${esc(p.label)}</a></th>`).join('')}</tr>`;
  const rows = BEHAVIORS.map((b) => `<tr><th scope="row">${esc(BEHAVIOR_LABEL[b])}</th>${PROVIDER_MATRIX.map((p) => {
    const f = p.facts[b];
    return f ? `<td title="${esc(f.value)}">${chip(f.basis)}</td>` : '<td class="none">not modelled</td>';
  }).join('')}</tr>`).join('');
  const grid = `<div class="table-scroll"><table class="matrix"><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
  const evidence = (f: Fact) => [f.note, f.ref].filter(Boolean).map((s) => linkOrText(s!)).join('<br>');
  const details = PROVIDER_MATRIX.map((p) => `
      <h3 id="${p.id}">${esc(p.label)}</h3>
      <p>${p.modelled ? `Ingest rules modelled: <code>meter.profile: ${p.id}</code> gives the recorder and the model these rules.` : 'Reads only. Its ingest rules are not modelled, so the recorder does not imitate it.'}</p>
      <div class="table-scroll"><table class="facts"><thead><tr><th>Behavior</th><th>What it does</th><th>Basis</th><th>Evidence</th></tr></thead><tbody>${BEHAVIORS.filter((b) => p.facts[b]).map((b) => {
        const f = p.facts[b]!;
        return `<tr><td>${esc(BEHAVIOR_LABEL[b])}</td><td>${esc(f.value)}</td><td>${chip(f.basis)}</td><td>${evidence(f)}</td></tr>`;
      }).join('')}</tbody></table></div>`).join('');
  return `${legend}\n      ${grid}\n${details}`;
}

/** Vite plugin: fills the generated sections (provider matrix, leakage scenarios) in any page that has their marker. */
export function providerMatrixPlugin() {
  return {
    name: 'billconcile-generated-sections',
    // These sections are rendered from engine sources that Vite bundles into the config once, at start-up. Restart
    // the dev server when one of them changes, or it keeps serving (or crashing on) the old tables.
    configureServer(server: { watcher: { add(p: string): void; on(e: 'change', f: (p: string) => void): void }; restart(): Promise<void> }) {
      const sources = ['causes.ts', 'providers-matrix.ts'].map((f) => fileURLToPath(new URL(`../../../packages/core/src/${f}`, import.meta.url)));
      sources.push(ACCURACY_SOURCE);
      for (const f of sources) server.watcher.add(f);
      server.watcher.on('change', (p) => { if (sources.includes(p)) void server.restart(); });
    },
    transformIndexHtml(html: string) {
      let out = html.includes(MARKER) ? html.replace(MARKER, renderProviderMatrix()) : html;
      if (out.includes(LEAKAGE_MARKER)) out = out.replace(LEAKAGE_MARKER, renderLeakageScenarios());
      if (out.includes(ACCURACY_MARKER)) out = out.replace(ACCURACY_MARKER, renderAccuracy());
      if (out.includes('<!-- sample:')) out = renderSamples(out);
      return out;
    },
  };
}
