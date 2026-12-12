import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { frontendModules } from './helpers/frontend-module.mjs';

const { load } = frontendModules();
const { entryStatusRefetchInterval, ENTRY_CONTROLS_UNSUPPORTED } = load('lib/native-entry-controls.ts');

test('only unsupported owners hide actions, transient failures keep them disabled', () => {
  for (const capability of [ENTRY_CONTROLS_UNSUPPORTED, null]) {
    const { load } = frontendModules({
      '@tanstack/react-query': { useQueryClient: () => ({}), useMutation: () => ({}), useQuery: ({ queryKey }) =>
        queryKey[0] === 'native-entry-status' ? { isError: true, error: { status: 409, capability }, dataUpdatedAt: 0 } : {} },
      '@/lib/auth-session': { sessionRevision: () => 1, getSessionSnapshot: () => ({}) }, '@/lib/auth-token': {},
    });
    const { NativeEntryControls } = load('components/bots/NativeEntryControls.tsx');
    const html = renderToStaticMarkup(React.createElement(NativeEntryControls, { server: 'fixture', botName: 'bot' }));
    if (capability) {
      assert.match(html, /does not support/i);
      assert.doesNotMatch(html, /<button/);
    } else {
      assert.match(html, /temporarily/i);
      assert.match(html, /<button[^>]+disabled/);
    }
  }
});

test('only an owner that does not permit entry controls stops polling; transient conflicts keep polling', () => {
  // Live 2026-10-05: V1 and V3 answered 409 "Registered owner does not permit native entry controls" every 5 s.
  assert.equal(entryStatusRefetchInterval({ status: 409, capability: ENTRY_CONTROLS_UNSUPPORTED }), false);
  // The upstream also answers 409 while a supported owner restarts or its reports are stale: keep polling.
  assert.equal(entryStatusRefetchInterval({ status: 409, capability: null }), 5000);
  assert.equal(entryStatusRefetchInterval({ status: 503 }), 5000);
  assert.equal(entryStatusRefetchInterval(new Error('network')), 5000);
  assert.equal(entryStatusRefetchInterval(null), 5000);
});
