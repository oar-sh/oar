// The paired relays, as the runtime wires them: the unlock storage, the
// client, the registry, the event and ask links, the inbox watch, the peer
// keys, the pairing, what the inbound routes read, the relay_tool's caller
// context and the loopback client for this relay's own agents. The runtime
// makes one, at the point it built them before. The services are made when
// this is (as at boot before, so the values they take then are read then);
// the closures read deps at each call. Each service has one instance, owned
// by the object this returns; the runtime keeps the event link in its own
// `relayEventLinkService` binding, and the registry's onRemove reads that one.

import os from 'os';
import { randomUUID as uuidv4 } from 'crypto';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { createRemoteRelayClient } from './remote-relay-client.mjs';
import { createRemoteRelayLoopbackClient } from './remote-relay-loopback.mjs';
import { createRemoteRelayRegistry } from './remote-relay-registry-service.mjs';
import { createRelayPairCodes, createRemoteRelayPairing } from './remote-relay-pairing.mjs';
import { createPeerKeyService } from './remote-relay-peer-keys.mjs';
import { INBOX_REMOTE_CHANGED_EVENT } from '../../shared/relay-asks.mjs';
import { createRemoteRelayCallerContext } from './remote-relay-caller-context.mjs';
import { createRelayAskLinkService } from './relay-ask-link-service.mjs';
import { createRemoteInboxWatchService } from './remote-inbox-watch-service.mjs';
import { createRelayEventLinkService } from './relay-event-link-service.mjs';
import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';

export function createRemoteRelayWiring(deps) {
  const { db } = deps;
  // Null when migration 0005 failed this boot (db-schema retries it next boot):
  // remotes still list and pair, nothing unlocks until then.
  const remoteRelayRepository = (() => {
    try {
      return createRemoteRelayRepository(db);
    } catch (error) {
      console.warn(`[remote-relays] unlock storage unavailable: ${error?.message || error}`);
      return null;
    }
  })();
  const remoteRelayClient = createRemoteRelayClient({
    // A closure: the registry owning the instance id is declared just below.
    getOwnRelayId: () => remoteRelayRegistry.instanceId(),
  });
  const remoteRelayRegistry = createRemoteRelayRegistry({
    readSetting: deps.readAppSettingValue,
    writeSetting: (key, value) => deps.stmts.upsertAppSetting.run(key, value, new Date().toISOString()),
    client: remoteRelayClient,
    repository: remoteRelayRepository,
    getSelfName: deps.getPwaAppName,
    hostname: os.hostname(),
    platform: process.platform,
    version: deps.runningVersion,
    emit: (event, payload) => deps.io.emit(event, payload),
    onRemove: (entry) => {
      void deps.relayEventLinkService?.noteRelayRemoved(entry);
      try { deps.relayAskService.noteRelayRemoved(entry?.id); } catch {}
    },
    // Live conversations and titles for the loop guard and agent rights; the rights' card.
    getConversation: (id) => deps.stmts.getConv.get(id),
    requestApproval: (request) => remoteRelayCallerContext.requestApproval(request),
    storageHold: () => deps.storageHold?.state?.() || null,
    maintenanceHold: () => deps.storageHold?.maintenance?.state?.() || null,
    logger: console,
  });
  const relayEventLinkService = createRelayEventLinkService({
    relayEvents: deps.relayEventService,
    registry: remoteRelayRegistry,
    client: remoteRelayClient,
    logger: console,
  });
  // The answers to asks this relay's agents put on paired relays; the person's answers held for theirs.
  const relayAskLinkService = createRelayAskLinkService({
    asks: deps.relayAskService, db, emit: (event) => deps.io.emit(event),
    registry: remoteRelayRegistry,
    client: remoteRelayClient,
    logger: console,
  });
  // Paired relays' cards a turn waits on: the badge here stays current, and
  // one relay pushes a card its own relay reached no device for.
  const remoteInboxWatchService = createRemoteInboxWatchService({
    registry: remoteRelayRegistry,
    client: remoteRelayClient,
    push: deps.pushDispatchService,
    hasSockets: () => deps.io.of('/').sockets.size > 0,
    emit: (event) => deps.io.emit(event),
    logger: console,
  });
  // Peer keys: paired relays sign in with a key of their own, and the relay part
  // of a remote origin is the registry entry the key names.
  // The open relay pairing code (`oar url --pair`), in memory only.
  const pairCodes = createRelayPairCodes();
  const remoteRelayPeerKeys = createPeerKeyService({
    registry: remoteRelayRegistry,
    client: remoteRelayClient,
    logger: console,
    pairCodes,
    // The local Inbox item on a relay's first refused claim.
    onRefusalNotice: () => {
      try { deps.io.emit(INBOX_REMOTE_CHANGED_EVENT); } catch {}
    },
  });
  remoteRelayRegistry.setPeerKeys(remoteRelayPeerKeys);
  remoteRelayClient.setPeerKeyHooks({
    worked: (relay) => remoteRelayPeerKeys.noteHeldKeyWorked(relay),
    refused: (relay) => remoteRelayPeerKeys.onHeldKeyRefused(relay),
    required: (relay) => remoteRelayPeerKeys.noteKeyRequired(relay),
  });
  const remoteRelayPairing = createRemoteRelayPairing({
    registry: remoteRelayRegistry,
    client: remoteRelayClient,
    basePath: deps.remotePath,
    peerKeys: remoteRelayPeerKeys,
    pairCodes,
    notifyPaired: (paired) => deps.pushDispatchService?.notifyRelayPaired?.(paired),
  });
  // Stored origins from before origin binding read as unverified: one line per
  // start says how many.
  try {
    const legacy = remoteRelayRepository?.countLegacyOrigins?.();
    if (legacy && (legacy.messages || legacy.conversations)) {
      console.log(`[remote-relays] ${legacy.messages} message and ${legacy.conversations} session origin${legacy.messages + legacy.conversations === 1 ? '' : 's'} from before paired relays had keys now read as unverified (they open nothing).`);
    }
  } catch {}
  // The boot that moved the owner token out of the config knows it once: every
  // pairing that used "this relay's own token" gets it stored as its own. Only
  // that boot: a token put back into the config, or a --token that differs,
  // is not the one those pairings used.
  {
    const legacyOwnerToken = deps.ownerSecretStore.migratedOwnerToken();
    if (legacyOwnerToken) {
      try {
        const converted = remoteRelayRegistry.convertOwnEntries(legacyOwnerToken);
        if (converted) console.log(`[remote-relays] ${converted} paired relay${converted === 1 ? '' : 's'} now keep their token themselves (the relay's own token is stored as a hash only).`);
      } catch (error) {
        console.warn(`[remote-relays] Could not convert pairings that used this relay's own token: ${error?.message || error}`);
      }
    }
  }
  // What the inbound routes need: no tokens, only ids, names and state.
  const remoteRelayInbound = {
    listRelays: () => remoteRelayRegistry.list().map(({ id, relayId, name, url, lastStatus, version, protocol, epoch, identityHold }) => ({ id, relayId, name, url, lastStatus, version, protocol, epoch, identityHold: !!identityHold })),
    selfNames: () => [remoteRelayRegistry.selfName()],
    inboundEnabled: () => remoteRelayRegistry.getSelfSettings().inboundEnabled,
    recordUnlock: (conversationId, relayId, messageId) => remoteRelayRepository?.recordUnlock(conversationId, relayId, messageId) ?? false,
    describeRelay: (id) => {
      const relay = remoteRelayRegistry.get(id);
      return relay ? { id: relay.id, name: relay.name, online: relay.lastStatus === 'online', version: relay.version } : null;
    },
    // Any entry by id, inbound-only ones too (listRelays leaves those out:
    // this relay never calls them, nor may its agents): what a verified
    // origin's weight is checked against.
    getRelay: (id) => {
      const relay = remoteRelayRegistry.get(id);
      return relay ? { id: relay.id, relayId: relay.relayId, name: relay.name, epoch: relay.epoch, identityHold: !!relay.identityHold, permission: relay.permission } : null;
    },
    repository: remoteRelayRepository, agentRights: remoteRelayRegistry.agentRights, instanceId: () => remoteRelayRegistry.instanceId(),
  };
  // The relay_tool: who is calling (live turn, provider, model, mode,
  // hops) and the Allow / Deny card write actions need in ask/plan mode.
  const remoteRelayCallerContext = createRemoteRelayCallerContext({
    db,
    repository: remoteRelayRepository,
    questions: deps.stmts,
    resolveLiveTurnQueueRow: deps.resolveLiveTurnQueueRow,
    formatQuestionRow: deps.formatQuestionRow,
    normalizeRelayMode: deps.normalizeRelayMode,
    defaultRelayMode: deps.defaultRelayMode,
    emit: (event, payload) => deps.io.emit(event, payload),
    notifyQuestion: (question) => {
      try { deps.relayEventService?.noteQuestion(question); } catch {}
      return deps.pushDispatchService.notifyQuestion?.(question);
    },
    uuid: uuidv4,
    logger: console,
  });
  // Agent sessions: this relay as a target of its own agents. Their calls reach
  // the routes in-process, the way a paired relay's reach them over HTTP.
  const remoteRelayLoopbackClient = createRemoteRelayLoopbackClient({
    handle: (req, res) => {
      const { app } = deps;
      return app(req, res);
    },
    getOwnRelayId: () => remoteRelayRegistry.instanceId(),
    // The calling agent's own token, never the owner token (nor one for a step token).
    getCallerToken: ({ principal, conversationId } = {}) => {
      if (principal?.kind === 'step') return '';
      try {
        if (principal?.kind === 'agent' && principal.agentKind === AGENT_TOKEN_KINDS.cli) {
          return deps.ownerSecretStore.mintAgentToken({ kind: AGENT_TOKEN_KINDS.cli });
        }
        const subject = principal?.kind === 'agent' && principal.conversationId ? principal.conversationId : conversationId;
        const { agentTokenForConversation } = deps;
        return agentTokenForConversation(subject);
      } catch {
        return '';
      }
    },
  });
  return {
    remoteRelayRepository,
    remoteRelayClient,
    remoteRelayRegistry,
    relayEventLinkService,
    relayAskLinkService,
    remoteInboxWatchService,
    remoteRelayPeerKeys,
    remoteRelayPairing,
    remoteRelayInbound,
    remoteRelayCallerContext,
    remoteRelayLoopbackClient,
  };
}
