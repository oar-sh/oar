// Two hand lists of provider types decide what a worker's background work
// gets: a turn of its own when it reports back (CONTINUATION_PROVIDER_TYPES)
// and whether its task set may retire a quiet sub-agent row
// (RUN_LISTING_PROVIDERS). A provider added to the registry fails here until
// it is in both lists or written out below with its reason.
import test from 'node:test';
import assert from 'node:assert/strict';

import { CONTINUATION_PROVIDER_TYPES } from './messages-worker-output-routes.mjs';
import { RUN_LISTING_PROVIDERS } from '../services/background-work-view.mjs';
import { REMOTE_RELAY_PROVIDERS } from '../../shared/remote-relay-contract.mjs';
import { MODEL_BRIDGE_PROVIDER_TYPES, modelBridgeProvider } from '../../shared/model-bridge-providers.mjs';
import { steerAgentLabelForProvider } from '../../shared/steer-settle-failure.mjs';
import { BOOTSTRAP_WINDOW_PROVIDERS } from './conversation-bootstrap-routes.mjs';
import { PIPELINE_WINDOW_PROVIDERS } from '../services/pipeline-executors.mjs';
import { relayInfoProviderLists } from '../services/remote-relay-info.mjs';
import { costChartProviders } from '../services/plan-usage-token-charts.mjs';
import { SELF_BINDING_PROVIDER_TYPES } from '../../shared/provider-routing.mjs';

// Every provider type: what relay_tool offers, the model bridge's kinds, and
// every type a session binds as (Qwen Image before relay_tool offers it).
const PROVIDERS = [...new Set([...REMOTE_RELAY_PROVIDERS, ...MODEL_BRIDGE_PROVIDER_TYPES, ...SELF_BINDING_PROVIDER_TYPES])];

const NOT_CONTINUED = Object.freeze({
  cursor: 'the Cursor worker posts no continuation turn: it starts no turn of its own',
  grok: 'the Grok worker posts no continuation turn: its background tasks report inside the turn that started them',
  deepseek: 'until S4: its Claude worker is not wired for continuation turns yet',
  qwen: 'Qwen Image is image-only: its turns start no background work that could report back',
});

const NOT_RUN_LISTING = Object.freeze({
  github: 'the Copilot SDK worker lists its detached shells, not every background sub-agent run',
  openai: 'the Copilot SDK worker lists its detached shells, not every background sub-agent run',
  'claude-cloud': 'the cloud worker follows a session that runs on claude.ai; its sets do not list every run',
  cursor: 'the Cursor worker reports no sub-agent runs in a task set',
  grok: 'the Grok worker\'s sets do not list every background sub-agent run',
  deepseek: 'until S4: its Claude worker\'s run listing is not wired yet',
  qwen: 'Qwen Image is image-only: its worker runs no sub-agents and no background tasks',
});

function checkList(name, list, exempt) {
  for (const provider of PROVIDERS) {
    if (Object.hasOwn(exempt, provider)) {
      assert.equal(list.has(provider), false, `${provider} is in ${name}: take its exemption out`);
      assert.ok(exempt[provider].length > 20, `${provider}: the exemption needs its reason`);
    } else {
      assert.equal(list.has(provider), true, `${provider} is missing from ${name} (add it, or write out why its worker does not need it)`);
    }
  }
  for (const provider of Object.keys(exempt)) assert.ok(PROVIDERS.includes(provider), `${name}: ${provider} is no provider any more`);
  for (const provider of list) assert.ok(PROVIDERS.includes(provider), `${name}: ${provider} is no provider`);
}

test('every agent provider gets continuation turns, or its exemption says why', () => {
  checkList('CONTINUATION_PROVIDER_TYPES', CONTINUATION_PROVIDER_TYPES, NOT_CONTINUED);
});

test('every agent provider\'s task set lists its runs, or its exemption says why', () => {
  checkList('RUN_LISTING_PROVIDERS', RUN_LISTING_PROVIDERS, NOT_RUN_LISTING);
});

// The other lists that must hold every bridge kind (the provider registry
// plan's inventory): they come from MODEL_BRIDGE_PROVIDER_TYPES, so a new
// bridge kind is in them by construction; these pin that it stays so.
test('every bridge kind is in the window, relay_tool, relay_info, cost chart lists and has its steer label', () => {
  const { settingsProviders, catalogLabels } = relayInfoProviderLists();
  for (const kind of MODEL_BRIDGE_PROVIDER_TYPES) {
    assert.ok(BOOTSTRAP_WINDOW_PROVIDERS.includes(kind), `${kind}: BOOTSTRAP_WINDOW_PROVIDERS`);
    assert.ok(PIPELINE_WINDOW_PROVIDERS.includes(kind), `${kind}: PIPELINE_WINDOW_PROVIDERS`);
    assert.ok(REMOTE_RELAY_PROVIDERS.includes(kind), `${kind}: REMOTE_RELAY_PROVIDERS`);
    assert.ok(settingsProviders.includes(kind), `${kind}: relay_info settings providers`);
    assert.equal(catalogLabels[kind], kind, `${kind}: relay_info catalog label`);
    assert.ok(costChartProviders().has(kind), `${kind}: cost chart providers`);
    assert.equal(steerAgentLabelForProvider(kind), modelBridgeProvider(kind).label, `${kind}: steer label`);
  }
  // The two window lists are one rule.
  assert.deepEqual([...BOOTSTRAP_WINDOW_PROVIDERS].sort(), [...PIPELINE_WINDOW_PROVIDERS].sort());
});
