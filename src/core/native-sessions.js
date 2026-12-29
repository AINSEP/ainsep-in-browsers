import { toolErrorFields } from '../protocol/errors.js';
import { fitToolReply } from '../protocol/replies.js';
import { createUploadStaging } from './native-uploads.js';

import { deferReplyEffect } from './reply-effect.js';

function checkpointPoster(channel, message, { signal, isCurrent, channelLost }) {
  return (progress, entry) => {
    if (signal.aborted || !isCurrent(channel)) return;
    try {
      channel.post({ type: 'checkpoint', id: message.id, owner: message.owner, progress, entries: [entry] });
    } catch {
      channelLost(channel);
    }
  };
}

// The companion holds its call deadlines while a card waits for the person. Returns the unsubscribe.
function approvalPoster(channel, message, { controller, isCurrent, channelLost }) {
  return controller.watchApprovals?.((waiting) => {
    if (!isCurrent(channel)) return;
    try {
      channel.post({ type: 'approvals', owner: message.owner, waiting });
    } catch {
      channelLost(channel);
    }
  });
}

export function createNativeSessions({ capabilities, controller, isCurrent, lost }, timers = {}) {
  const channelLost = (channel) => {
    if (isCurrent(channel)) lost();
  };
  const owners = new Set();
  const calls = new Map();
  const uploads = createUploadStaging();
  let transitions = new Map();
  let sessionNumber = 0;

  function clear(stopped) {
    for (const { call } of calls.values()) call.abort();
    calls.clear();
    uploads.clear();
    for (const owner of owners) controller.disconnect(owner, { stopped });
    owners.clear();
    transitions = new Map();
  }

  /** @param {{ stopped?: boolean, afterReply?: import('./reply-effect.js').AfterReply }} [options] */
  function end(owner, options = {}) {
    const { stopped = false, afterReply } = options;
    if (!owners.delete(owner)) return false;
    controller.disconnect(owner, { stopped });
    uploads.dropOwner(owner.slice('agent:'.length));
    abortOwnerCalls(calls, owner, afterReply);
    return true;
  }

  const start = (message, owner) => startSession(message, { owner, controller, owners, number: ++sessionNumber });
  const receive = (channel, message) =>
    receiveSessionMessage(channel, message, {
      capabilities,
      controller,
      isCurrent,
      start,
      owners,
      end,
      calls,
      uploads,
      transitions,
      timers,
      channelLost,
    });

  return {
    clear,
    receive,
    stop: (channel, request) => stopSession(channel, request, { end, calls, isCurrent, channelLost }),
    forwarded: (message) => acknowledge(transitions, message),
  };
}

function receiveSessionMessage(channel, message, context) {
  const { start, owners, end, calls, uploads, transitions } = context;
  const owner = `agent:${message.owner}`;
  if (message.type === 'session-start') return start(message, owner);
  if (!owners.has(owner)) return;
  uploads.receive(message);
  if (message.type === 'session-end') end(owner);
  if (message.type === 'cancel') cancelSessionCall(message.id, owner, { calls, uploads });
  if (
    message.type === 'call' &&
    typeof message.id === 'string' &&
    !calls.has(message.id) &&
    !transitions.has(message.id)
  ) {
    return runCall(channel, message, { ...context, owner });
  }
}

function stopSession(channel, { owner, afterReply }, { end, calls, isCurrent, channelLost }) {
  if (!end(owner, { stopped: true, afterReply })) return false;
  const finish = () => {
    if (!isCurrent(channel)) return;
    abortOwnerCalls(calls, owner);
    postSessionStop(channel, owner, channelLost);
  };
  if (afterReply) afterReply(finish);
  else finish();
  return true;
}

function postSessionStop(channel, owner, channelLost) {
  try {
    channel.post({ type: 'session-stop', owner: owner.slice('agent:'.length) });
  } catch {
    channelLost(channel);
  }
}

function startSession({ label, clientApprovals }, { owner, controller, owners, number }) {
  const generic = `MCP session ${number}`;
  controller.connect(owner, (typeof label === 'string' && label.trim()) || generic, {
    clientApprovals: clientApprovals === true,
  });
  owners.add(owner);
}

function acknowledge(transitions, { id, owner }) {
  const entry = transitions.get(id);
  if (entry?.sent && entry.owner === owner) entry.finish();
}

function registerTransition({ id, owner }, { transitions, timers }) {
  return (effect) => {
    if (transitions.has(id)) throw new Error('A connection transition is already pending for this call.');
    const finish = deferReplyEffect(() => {
      transitions.delete(id);
      effect();
    }, timers);
    transitions.set(id, { owner, finish, sent: false });
  };
}

function abortOwnerCalls(calls, owner, afterReply) {
  for (const [id, entry] of calls) {
    if (entry.owner !== owner || entry.afterReply === afterReply) continue;
    calls.delete(id);
    entry.call.abort();
  }
}

function cancelSessionCall(id, owner, { calls, uploads }) {
  const pending = calls.get(id);
  if (pending && pending.owner !== owner) return;
  pending?.call.abort();
  uploads.drop(id);
}

function developerPoster(channel, { owner: nativeOwner }, { owner, owners, isCurrent, channelLost }) {
  return (event) => {
    if (!owners.has(owner) || !isCurrent(channel)) return;
    try {
      channel.post({ type: 'developer-event', ...event, owner: nativeOwner });
    } catch {
      channelLost(channel);
    }
  };
}

function subscribesConsole(name, args) {
  if (name === 'browser_batch') return args.steps.some((step) => subscribesConsole(step.name, step.arguments));
  return name === 'browser_console' && args.action === 'subscribe';
}

async function runCall(channel, message, context) {
  const { owner, isCurrent, uploads, calls, controller, capabilities, channelLost, transitions } = context;
  const call = new AbortController();
  const afterReply = registerTransition(message, context);
  const entry = { owner, call, afterReply };
  calls.set(message.id, entry);
  const { signal } = call;
  const checkpoint = checkpointPoster(channel, message, { signal, isCurrent, channelLost });
  const unwatch = approvalPoster(channel, message, context);
  let reply;
  try {
    const upload = uploads.take(message.id, message.owner);
    const args = capabilities.validateCall(message.name, message.args);
    const emitDeveloper = subscribesConsole(message.name, args)
      ? developerPoster(channel, message, context)
      : undefined;
    const options = { args, signal, checkpoint, upload, afterReply, ...(emitDeveloper && { emitDeveloper }) };
    reply = { result: await controller.call(owner, message.name, options) };
  } catch (error) {
    reply = toolErrorFields(error);
  }
  unwatch?.();
  if (calls.get(message.id) !== entry) return;
  calls.delete(message.id);
  const transition = transitions.get(message.id);
  if (transition) transition.sent = true;
  channel.post(
    fitToolReply({
      type: 'result',
      id: message.id,
      ...reply,
      ...(transition && { transition: true, owner: message.owner }),
    }),
  );
}
