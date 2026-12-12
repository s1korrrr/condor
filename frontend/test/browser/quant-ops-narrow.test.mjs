import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { frontendModules } from '../helpers/frontend-module.mjs';

const { load } = frontendModules();
const { TileGrid } = load('features/quant-ops/kit/grid.tsx');
const { MetricCard } = load('features/quant-ops/primitives.tsx');
const styles = ['kit/kit.css', 'quant-ops.css'].map(file =>
  readFileSync(new URL(`../../src/features/quant-ops/${file}`, import.meta.url), 'utf8')).join('\n');

test('150 px grid cells keep the state word and evidence visible without focus', () => {
  const states = [
    ['unavailable', 'No owner report', 'Unavailable'], ['stale', 'No heartbeat', 'Stale'],
    ['incomplete', '1 of 3 owners', 'Partial'], ['loading', '3 of 5 coins', 'Loading'],
    ['unsupported', 'On this controller', 'Unsupported'], ['error', 'Report failed', 'Error'],
  ];
  const cards = states.map(([kind, reason]) => React.createElement(MetricCard, {
    key: kind, panelId: kind, title: 'Owner report', value: '—', state: { kind, reason },
  }));
  const grid = renderToStaticMarkup(React.createElement(TileGrid, { label: 'Reports', max: 2, gap: 10 }, cards));
  const html = `<!doctype html><meta charset="utf-8"><style>${styles}</style>
    <main data-quant-ops><div style="width:310px">${grid}</div></main>
    <output></output><script>
      document.querySelector('output').textContent = JSON.stringify(Array.from(document.querySelectorAll('.q-tile-cell'), cell => {
        const chip = cell.querySelector('.q-state');
        return [cell.clientWidth, chip.innerText, chip.scrollWidth <= chip.clientWidth && cell.scrollWidth <= cell.clientWidth];
      }));
    </script>`;
  const dom = execFileSync(process.env.CHROME_BIN ?? 'google-chrome', [
    '--headless', '--disable-background-networking', '--no-first-run', '--dump-dom',
    `data:text/html;base64,${Buffer.from(html).toString('base64')}`,
  ], { encoding: 'utf8', timeout: 20_000 });
  const actual = JSON.parse(dom.match(/<output>(.*?)<\/output>/)[1]);
  assert.deepEqual(actual, states.map(([, reason, label]) => [150, `${label} · ${reason}`, true]));
});
