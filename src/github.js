// GitHub push webhook: HMAC verification and the Express route handler.
const crypto = require('crypto');

function verifySignature(secret, rawBody, header) {
  if (!secret || !header || !Buffer.isBuffer(rawBody)) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Remembers the last few keys so a redelivered webhook isn't posted twice.
function recentSet(limit = 500) {
  const keys = new Set();
  return {
    has: (k) => keys.has(k),
    add(k) {
      keys.add(k);
      if (keys.size > limit) keys.delete(keys.values().next().value);
    },
  };
}

// deps: { secret, store, send(channelId, text), format(payload) }
// Every distinct push is posted. GitHub does not retry a refused delivery, so
// the old 5-second per-repo cooldown silently lost a second quick push.
// Only true duplicates (same delivery id, or the same head commit) are skipped.
function githubHandler({ secret, store, send, format }) {
  const seen = recentSet();
  return async (req, res) => {
    if (!secret) return res.status(503).send('GITHUB_WEBHOOK_SECRET is not set');
    if (!verifySignature(secret, req.body, req.get('x-hub-signature-256'))) return res.sendStatus(401);

    const event = req.get('x-github-event');
    if (event === 'ping') return res.sendStatus(200);
    if (event !== 'push') return res.sendStatus(204);

    let payload;
    try {
      payload = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.sendStatus(400);
    }
    const repo = payload.repository?.full_name?.toLowerCase();
    if (!repo || !payload.commits?.length) return res.sendStatus(204);

    const channels = store.channelsFor(repo);
    if (!channels.length) return res.status(404).send('No channel watches this repo');

    const keys = [req.get('x-github-delivery'), payload.after && `${repo}@${payload.ref}@${payload.after}`].filter(Boolean);
    if (keys.some((k) => seen.has(k))) return res.sendStatus(200);

    let text;
    try {
      text = await format(payload);
    } catch (err) {
      console.error('Failed to format push:', err.message);
      return res.sendStatus(500);
    }

    // One channel the bot can no longer reach must not block the others, and
    // a partial success is still a success (a redelivery would double-post).
    const results = await Promise.allSettled(channels.map((c) => send(c, text)));
    results.forEach((r, i) => {
      if (r.status === 'rejected') console.error(`Failed to post push to channel ${channels[i]}:`, r.reason?.message);
    });
    if (results.some((r) => r.status === 'fulfilled')) {
      keys.forEach((k) => seen.add(k));
      return res.sendStatus(200);
    }
    return res.sendStatus(500);
  };
}

module.exports = { verifySignature, githubHandler };
