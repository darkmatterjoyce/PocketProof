// Only the extension (not the web page) can talk to the guardian on this computer.
const GUARDIAN = 'http://localhost:8787';

const ROUTES = { 'pocketproof-check': '/api/check', 'pocketproof-quiz': '/api/quiz', 'pocketproof-request': '/api/request', 'pocketproof-status': '/api/request-status', 'pocketproof-perk': '/api/perk' };

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const path = ROUTES[msg?.type];
  if (!path) return;
  fetch(`${GUARDIAN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(msg.type === 'pocketproof-check' ? msg.snapshot : msg.payload ?? { seq: msg.seq, choice: msg.choice }),
  })
    .then(async (r) => {
      const data = await r.json();
      sendResponse(r.ok ? { ok: true, data } : { ok: false, error: data.error || `HTTP ${r.status}` });
    })
    .catch(() => sendResponse({ ok: false, error: 'guardian offline' }));
  return true; // keep the channel open for the async reply
});
