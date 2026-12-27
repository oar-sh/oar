// The vendor adapters of the model bridge. Each one registers its factory
// (registerBridgeAdapterFactory in bridge-adapter.mjs) when imported here;
// the bridge worker imports this module before it builds its kind's adapter.
// A kind without an adapter fails its worker's start with
// "model-bridge: no adapter for <kind>".
import './openai/openai-adapter.mjs';
import './gemini/gemini-adapter.mjs';
