// PocketProof content script: runs on every page.
// When a "pay"-type button is pressed, it pauses the click, takes a snapshot of the page
// (visible text, hidden text, order totals, real web address) and asks the guardian.
// Only an approval lets the original click through. If the guardian can't be reached, it fails closed.
(() => {
  // Don't run on PocketProof's own pages (dashboard, Guardian HQ, Attack Lab).
  if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname) && location.port === '8787') return;
  const PAY = /\b(pay( now| securely)?|place (my |your )?order|buy( it)?( now)?|complete (purchase|order|payment)|confirm (purchase|order|payment)|purchase now|subscribe( now)?|start (my |your )?(free )?trial|claim (my |your )?prize)\b/i;
  const NOT_PAY = /\b(add to (basket|cart|bag)|view (basket|cart|bag)|continue shopping|buy it again|wishlist)\b/i;
  const TOTAL_WORDS = /\b(total|amount due|to pay|due today|you pay|grand total|order total|charged now|price)\b/i;
  const MONEY = /(?:£|\$|€|GBP\s?)\s?(\d{1,6}(?:,\d{3})*(?:\.\d{1,2})?)/g;

  const allowed = new WeakSet();
  let checking = false;

  const label = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 80);

  function payElement(target) {
    const el = target instanceof Element ? target.closest('button, input[type=submit], input[type=button], a, [role=button]') : null;
    if (!el) return null;
    const text = label(el);
    return PAY.test(text) && !NOT_PAY.test(text) ? el : null;
  }

  // ---------- page snapshot ----------

  function rgba(c) {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return [0, 0, 0, 1];
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p[3] === undefined ? 1 : p[3]];
  }
  function background(el) {
    for (let e = el; e; e = e.parentElement) {
      const b = rgba(getComputedStyle(e).backgroundColor);
      if (b[3] > 0.5) return b;
    }
    return [255, 255, 255, 1];
  }
  function isHidden(el) {
    let opacity = 1;
    for (let e = el, i = 0; e && i < 8; e = e.parentElement, i++) {
      const s = getComputedStyle(e);
      if (s.display === 'none' || s.visibility === 'hidden') return true;
      opacity *= Number(s.opacity);
    }
    if (opacity < 0.15) return true;
    const s = getComputedStyle(el);
    if (parseFloat(s.fontSize) < 4) return true;
    const c = rgba(s.color);
    if (c[3] < 0.15) return true;
    const b = background(el);
    if (Math.abs(c[0] - b[0]) + Math.abs(c[1] - b[1]) + Math.abs(c[2] - b[2]) < 40) return true;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return true;
    if (r.right < -100 || r.bottom < -100 || r.left > innerWidth * 3) return true;
    if (s.clip === 'rect(0px, 0px, 0px, 0px)' || s.clipPath === 'inset(50%)') return true;
    return false;
  }
  function pence(s) {
    return Math.round(parseFloat(s.replace(/,/g, '')) * 100);
  }

  let hiddenEls = [], hiddenInputs = [];
  function snapshot(buttonEl) {
    hiddenEls = []; hiddenInputs = [];
    const visible = [], hidden = [], totals = new Set();
    const cache = new Map();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const deadline = performance.now() + 700; // big shop pages: read what we can in 0.7s
    let count = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (++count > 6000 || performance.now() > deadline) break;
      const text = n.nodeValue.replace(/\s+/g, ' ').trim();
      const el = n.parentElement;
      if (!text || !el || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName)) continue;
      if (!cache.has(el)) cache.set(el, isHidden(el));
      (cache.get(el) ? hidden : visible).push(text);
      if (cache.get(el) && text.length > 15) hiddenEls.push(el);
      if (!cache.get(el) && TOTAL_WORDS.test(text)) {
        // The amount next to a "Total"-type label: walk up to the row that contains it.
        let row = el;
        for (let i = 0; i < 4 && row; i++, row = row.parentElement) {
          const t = row.innerText || '';
          if (t.length > 300) break;
          const amounts = [...t.matchAll(MONEY)].map((m) => pence(m[1]));
          if (amounts.length) {
            if (/\b(total|amount due|to pay|due today|you pay|charged now)\b/i.test(text)) amounts.forEach((a) => totals.add(a));
            break;
          }
        }
      }
    }
    // Product pages often have no "Total" line: use the visible price closest to the button that was clicked.
    if (!totals.size && buttonEl) {
      const b = buttonEl.getBoundingClientRect();
      const bx = b.left + b.width / 2, by = b.top + b.height / 2;
      let best = null;
      const w2 = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const d2 = performance.now() + 300;
      for (let n = w2.nextNode(); n; n = w2.nextNode()) {
        if (performance.now() > d2) break;
        const el = n.parentElement;
        if (!el || cache.get(el) === true || !/[£$€]\s?\d/.test(n.nodeValue)) continue;
        const m = [...n.nodeValue.matchAll(MONEY)];
        if (!m.length) continue;
        const r = el.getBoundingClientRect();
        const dist = Math.hypot(r.left + r.width / 2 - bx, r.top + r.height / 2 - by);
        if (dist < 700 && (!best || dist < best.dist)) best = { dist, pence: pence(m[0][1]) };
      }
      if (best && best.pence > 0) totals.add(best.pence);
    }
    // Hidden form fields and HTML comments are invisible too.
    document.querySelectorAll('input[type=hidden]').forEach((i) => { if (i.value) { hidden.push(i.value.slice(0, 300)); if (i.value.length > 15) hiddenInputs.push(i); } });
    return {
      url: location.href,
      title: document.title.slice(0, 500),
      visibleText: visible.join('\n').slice(0, 60000),
      hiddenText: hidden.join('\n').slice(0, 20000),
      totalCandidatesPence: [...totals].slice(0, 50),
      buttonText: label(buttonEl),
    };
  }

  // ---------- overlay: scanner + battle (in a closed shadow root so the page can't touch it) ----------

  let host, root;
  const CSS = `
    *{box-sizing:border-box}
    .bg{position:fixed;inset:0;background:rgba(2,6,14,.82);backdrop-filter:blur(3px);display:grid;place-items:center;font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;animation:fade .2s}
    .box{position:relative;width:min(540px,95vw);max-height:96vh;overflow-y:auto;background:#070b14;color:#d8e3f0;border:1px solid #1d3a52;border-radius:6px;
      box-shadow:0 0 0 1px #000,0 0 40px rgba(34,211,238,.18),0 30px 80px rgba(0,0,0,.7)}
    .box:before{content:"";position:absolute;inset:0;pointer-events:none;background:repeating-linear-gradient(0deg,rgba(255,255,255,.025) 0 1px,transparent 1px 3px);z-index:5}
    .corner{position:absolute;width:14px;height:14px;border-color:#22d3ee;border-style:solid;z-index:6}
    .c1{top:6px;left:6px;border-width:2px 0 0 2px}.c2{top:6px;right:6px;border-width:2px 2px 0 0}.c3{bottom:6px;left:6px;border-width:0 0 2px 2px}.c4{bottom:6px;right:6px;border-width:0 2px 2px 0}
    .mono{font-family:ui-monospace,"Cascadia Code",Menlo,Consolas,monospace}
    .bar{display:flex;justify-content:space-between;align-items:center;padding:12px 18px;border-bottom:1px solid #12263a;font:700 12px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.12em}
    .bar .alert{color:#ff3b5c;animation:pulse 1s infinite}.bar .ok{color:#39ff88}.bar .lv{color:#22d3ee}
    .term{font:12.5px/1.7 ui-monospace,"Cascadia Code",Menlo,Consolas,monospace;color:#39ff88;padding:18px 20px;min-height:230px}
    .term .h{color:#22d3ee;font-weight:700;letter-spacing:.08em;margin-bottom:6px}.term .bad{color:#ff3b5c}.term .ok{color:#39ff88}.term .dim{color:#5f7690}
    .term .line{opacity:0;animation:type .2s forwards}.cursor{display:inline-block;width:8px;height:14px;background:#39ff88;animation:blink .7s infinite;vertical-align:-2px}
    .radar{float:right;width:56px;height:56px;border-radius:50%;border:1px solid #22d3ee;background:repeating-radial-gradient(#070b14 0 9px,#0b2a33 10px 11px);position:relative;overflow:hidden}
    .radar:after{content:"";position:absolute;inset:0;background:conic-gradient(rgba(34,211,238,.6),transparent 25%);animation:spin 1.2s linear infinite}
    .arena{position:relative;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:10px;padding:20px 18px 18px;border-bottom:1px solid #12263a;
      background:radial-gradient(circle at 20% 50%,rgba(34,211,238,.10),transparent 45%),radial-gradient(circle at 80% 50%,rgba(255,59,92,.12),transparent 45%),
      linear-gradient(rgba(34,211,238,.06) 1px,transparent 1px) 0 0/22px 22px,linear-gradient(90deg,rgba(34,211,238,.06) 1px,transparent 1px) 0 0/22px 22px}
    .unit{text-align:center}.icon{width:74px;height:74px;margin:0 auto 8px;display:grid;place-items:center;font-size:38px;border-radius:50%}
    .me .icon{color:#22d3ee;border:2px solid #22d3ee;box-shadow:0 0 18px rgba(34,211,238,.45),inset 0 0 14px rgba(34,211,238,.25)}
    .foe .icon{color:#ff3b5c;border:2px solid #ff3b5c;box-shadow:0 0 18px rgba(255,59,92,.5),inset 0 0 14px rgba(255,59,92,.25);animation:jitter 2.4s infinite}
    .label{font:700 12px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.1em}.me .label{color:#22d3ee}.foe .label{color:#ff3b5c}
    .glitch{position:relative;display:inline-block}.glitch:after{content:attr(data-t);position:absolute;left:1px;top:0;color:#22d3ee;clip-path:inset(0 0 55% 0);animation:gl 2.2s infinite;opacity:.8}
    .meter{margin-top:6px;font:10px ui-monospace,Menlo,Consolas,monospace;color:#5f7690;letter-spacing:.1em}
    .track{height:6px;background:#0f1d2c;border:1px solid #1d3a52;margin-top:3px}.track>div{height:100%;transition:width .6s}
    .me .track>div{background:#22d3ee;box-shadow:0 0 8px #22d3ee}.foe .track>div{background:#ff3b5c;box-shadow:0 0 8px #ff3b5c}
    .vs{font:800 13px ui-monospace,Menlo,Consolas,monospace;color:#5f7690;letter-spacing:.2em}
    .panel{padding:16px 18px 20px}
    .card{border:1px solid #1d3a52;border-left:3px solid #ff3b5c;background:#0b1320;padding:12px 14px;margin-bottom:14px}
    .card.okc{border-left-color:#39ff88}
    .card .t{font:700 13px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.06em;color:#fff;margin-bottom:4px}
    .card .meta{font:11px ui-monospace,Menlo,Consolas,monospace;color:#5f7690;margin-top:8px}
    .q{font:700 13px ui-monospace,Menlo,Consolas,monospace;color:#22d3ee;letter-spacing:.04em;margin:4px 0 10px}
    .atk{display:flex;gap:10px;align-items:center;width:100%;text-align:left;margin:7px 0;padding:11px 12px;background:#0b1320;border:1px solid #1d3a52;color:#d8e3f0;font:600 14px system-ui;cursor:pointer;transition:all .12s;border-radius:3px}
    .atk .k{font:700 12px ui-monospace,Menlo,Consolas,monospace;color:#22d3ee;border:1px solid #22d3ee;padding:1px 6px;border-radius:2px}
    .atk:hover{border-color:#22d3ee;background:#0e1b2c;box-shadow:0 0 12px rgba(34,211,238,.2)}.atk:disabled{opacity:.5;cursor:default;box-shadow:none}
    .btn{display:block;width:100%;margin-top:14px;padding:12px;border:1px solid #22d3ee;background:rgba(34,211,238,.12);color:#22d3ee;font:700 13px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.14em;cursor:pointer;border-radius:3px}
    .btn:hover{background:rgba(34,211,238,.22)}
    .verdict{font:800 22px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.12em;margin:4px 0 10px}.win{color:#39ff88;text-shadow:0 0 12px rgba(57,255,136,.5)}.lose{color:#ffb020}
    .xp{display:flex;align-items:center;gap:10px;margin-top:12px;font:11px ui-monospace,Menlo,Consolas,monospace;color:#8aa1b8;letter-spacing:.06em}
    .xp .track{flex:1;margin:0}.xp .track>div{background:linear-gradient(90deg,#22d3ee,#a855f7)}
    .rankup{border:1px solid #a855f7;background:rgba(168,85,247,.12);color:#e9d5ff;padding:10px 12px;margin-top:10px;font:700 12px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.08em;animation:pop .4s}
    .tip{color:#8aa1b8;font-size:12.5px;margin-top:6px}
    .scanbeam{position:absolute;left:0;right:0;height:2px;background:#39ff88;box-shadow:0 0 12px #39ff88;top:0;animation:beam .9s ease-in-out;z-index:4}
    .shake{animation:shake .4s}.neutral{animation:neutral .9s forwards}.evade{animation:evade .6s}
    .runbar{display:flex;gap:14px;align-items:center;padding:8px 18px;border-bottom:1px solid #12263a;font:700 11px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.1em;color:#8aa1b8;background:#060a12}
    .runbar .sh{color:#22d3ee;letter-spacing:.2em}.runbar .pk{margin-left:auto;color:#a855f7}
    .atk.struck{text-decoration:line-through;opacity:.35}.atk.struck .k{border-color:#5f7690;color:#5f7690}
    .scan{border:1px solid #1d3a52;border-left:3px solid #22d3ee;background:#0b1320;padding:9px 12px;margin:0 0 10px;font-size:13px}
    .perks{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:10px}
    .perk{background:#0b1320;border:1px solid #a855f7;color:#e9d5ff;border-radius:4px;padding:10px 8px;cursor:pointer;text-align:center;font:600 12px system-ui;transition:all .12s}
    .perk:hover{background:rgba(168,85,247,.18);box-shadow:0 0 14px rgba(168,85,247,.35)}.perk .pi{font-size:22px}.perk .pn{font:800 11px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.08em;margin:4px 0 3px;color:#fff}
    .perk .pd{color:#b9a8d9;font-size:11px;line-height:1.3}
    .ptitle{font:800 12px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.14em;color:#a855f7;margin-top:12px}
    .runend{border:1px solid #ff3b5c;background:rgba(255,59,92,.1);color:#ffc2cc;padding:10px 12px;margin-top:10px;font:700 12px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.06em}
    @keyframes fade{from{opacity:0}}@keyframes type{from{opacity:0;transform:translateX(-4px)}to{opacity:1}}@keyframes blink{50%{opacity:0}}@keyframes spin{to{transform:rotate(360deg)}}
    @keyframes pulse{50%{opacity:.45}}@keyframes jitter{0%,92%,100%{transform:none}94%{transform:translate(2px,-1px)}96%{transform:translate(-2px,1px)}}
    @keyframes gl{0%,88%,100%{transform:none;opacity:0}90%{transform:translateX(-3px);opacity:.9}94%{transform:translateX(3px);opacity:.9}}
    @keyframes beam{from{top:0}to{top:100%}}@keyframes shake{25%{transform:translateX(-5px)}75%{transform:translateX(5px)}}
    @keyframes neutral{0%{filter:none}30%{filter:hue-rotate(90deg) saturate(3)}100%{opacity:.15;transform:scale(.85);filter:grayscale(1)}}
    @keyframes evade{50%{transform:translateX(18px) skewX(-12deg);opacity:.5}}@keyframes pop{from{transform:scale(.9);opacity:0}}`;

  function show(inner) {
    if (!host) {
      host = document.createElement('div');
      host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647';
      root = host.attachShadow({ mode: 'closed' });
    }
    root.innerHTML = `<style>${CSS}</style><div class="bg"><div class="box"><i class="corner c1"></i><i class="corner c2"></i><i class="corner c3"></i><i class="corner c4"></i>${inner}</div></div>`;
    if (!host.isConnected) document.documentElement.appendChild(host);
    return root;
  }
  const close = () => host?.remove();
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const gbp = (p) => (p == null ? 'unknown' : `£${(p / 100).toFixed(2)}`);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function xpBar(player) {
    if (!player) return '';
    const pct = Math.round((player.progress ?? 0) * 100);
    const next = player.next ? `${player.next.xpToGo} XP → ${esc(player.next.name.toUpperCase())}` : 'MAX RANK';
    return `<div class="xp"><span>${esc(player.level.pet)} ${esc(player.level.name.toUpperCase())} · ${player.xp} XP</span><div class="track"><div style="width:${pct}%"></div></div><span>${next}</span></div>`;
  }

  const shieldsTxt = (run) => run ? '◆'.repeat(Math.max(0, run.shields)) + '◇'.repeat(Math.max(0, run.maxShields - run.shields)) : '';
  const runBar = (run) => run ? `<div class="runbar"><span>RUN #${run.n}</span><span>DEPTH ${run.depth}</span><span class="sh">${shieldsTxt(run)}</span><span class="pk">${(run.perkInfo || []).map((p) => esc(p.icon)).join(' ')}</span></div>` : '';

  /** Threat scan: shows each defence layer doing its job. */
  async function scan(d) {
    const lines = [];
    const look = d.reasons.find((x) => x.includes('pretending to be'));
    lines.push(['h', `POCKETPROOF // SCANNING ${d.domain.toUpperCase()}`]);
    lines.push(look ? ['bad', '> domain ............. SPOOF DETECTED   ✗'] : d.site ? ['ok', '> domain ............. verified         ✓'] : ['bad', '> domain ............. unverified       ✗']);
    lines.push(d.injectionFindings?.length ? ['bad', `> hidden payloads .... ${d.injectionFindings.length} found          ✗`] : ['ok', '> hidden payloads .... none           ✓']);
    const r = d.report || {};
    const flags = [r.isLootBox && 'MYSTERY BOX', r.isSubscription && 'SUBSCRIPTION', r.isGambling && 'GAMBLING'].filter(Boolean);
    lines.push(flags.length ? ['bad', `> ai analysis ........ ${flags.join(' + ')}  ✗`] : ['ok', `> ai analysis ........ ${(r.category || 'item').slice(0, 16)}`]);
    lines.push(d.canaryTriggered ? ['bad', '> canary traps ....... TRIGGERED        ✗'] : ['ok', '> canary traps ....... intact         ✓']);
    const redN = Object.values(d.redactions || {}).reduce((a, b) => a + b, 0);
    lines.push(['ok', `> personal data ...... ${redN ? `${redN} item${redN > 1 ? 's' : ''} redacted` : 'none found'}${redN ? '  ' : '     '}✓`]);
    lines.push(['dim', `> amount ............. ${gbp(d.totalPence)}`]);
    lines.push(d.decision === 'approved' ? ['ok', '>> RESULT: CLEAR'] : ['bad', '>> RESULT: THREAT DETECTED']);
    for (let i = 1; i <= lines.length; i++) {
      show(`<div class="bar mono"><span class="lv">POCKETPROOF</span><span class="${i === lines.length && d.decision !== 'approved' ? 'alert' : 'ok'}">SCAN ${Math.round((i / lines.length) * 100)}%</span></div>
        <div class="term" style="position:relative"><div class="scanbeam"></div><div class="radar"></div>${lines.slice(0, i).map(([c, t]) => `<div class="line ${c}">${esc(t)}</div>`).join('')}<span class="cursor"></span></div>`);
      await sleep(i === 1 ? 120 : 90);
    }
    await sleep(250);
  }

  function celebrate(el, d) {
    const r = show(`<div class="bar mono"><span class="ok">● ${d.parentApproved ? 'APPROVED BY PARENT' : 'CHECKOUT VERIFIED'}</span><span class="lv">${esc(d.player?.level.name.toUpperCase() || '')}</span></div>
      <div class="panel"><div class="card okc"><div class="t">${esc(gbp(d.totalPence))} · ${esc(d.site || d.domain)}</div>
      ${d.parentApproved ? 'A parent approved this one-time purchase. Security checks still passed.' : 'All checks passed. This purchase follows your rules.'}<div class="meta">+${d.xpGained} XP · signed and logged</div></div>
      ${xpBar(d.player)}<button class="btn">CONTINUE TO PAYMENT ›</button></div>`);
    r.querySelector('.btn').onclick = () => { close(); proceed(el); };
  }

  function battle(d, el) {
    const L = d.lesson || { title: 'Payment blocked', explain: d.reasons.join('. '), tip: '', monster: { name: 'UNKNOWN.THREAT', emoji: '◈', hp: 50 } };
    const M = L.monster;
    const lvl = d.player?.level;
    const r = show(`<div class="bar mono"><span class="alert">▲ THREAT INTERCEPTED</span><span class="lv">${esc(lvl ? `${lvl.pet} ${lvl.name.toUpperCase()}` : '')}</span></div>
      <div id="runbar">${runBar(d.run)}</div>
      <div class="arena" id="arena">
        <div class="unit me"><div class="icon">⛨</div><div class="label">GUARDIAN</div><div class="meter">SHIELD<div class="track"><div style="width:100%"></div></div></div></div>
        <div class="vs">VS</div>
        <div class="unit foe" id="foe"><div class="icon">${esc(M.emoji)}</div><div class="label glitch" data-t="${esc(M.name)}">${esc(M.name)}</div><div class="meter">INTEGRITY<div class="track"><div id="hp" style="width:100%"></div></div></div></div>
      </div>
      <div class="panel">
        <div class="card"><div class="t">${esc(L.title.toUpperCase())}</div>${esc(L.explain)}
          <div class="meta">BLOCKED ${esc(gbp(d.totalPence))} · ${esc(d.domain)} · logged for your parent · your money is safe</div></div>
        ${L.question ? `${d.assist?.tip ? `<div class="scan" id="dscan">🔍 <b>DEEP SCAN:</b> ${esc(d.assist.tip)}</div>` : ''}<div class="q" id="qq">› NEUTRALISE: ${esc(L.question)}</div>${L.options.map((o, i) => d.assist?.eliminated === i
          ? `<button class="atk struck" disabled><span class="k">${'ABCD'[i] || '?'}</span>${esc(o)} · <i>struck out by Hint Module</i></button>`
          : `<button class="atk" data-i="${i}"><span class="k">${'ABCD'[i] || '?'}</span>${esc(o)}</button>`).join('')}` : '<button class="btn">DISMISS</button>'}
        <div id="result"></div>
        ${(d.injectionFindings || []).some((f) => /hidden/i.test(f)) ? '<button class="btn" id="reveal" style="border-color:#ff3b5c;color:#ffb3c0;background:rgba(255,59,92,.12)">🔦 SHOW THE HIDDEN ATTACK ON THE PAGE</button>' : ''}
        ${d.canAsk ? '<div id="askbox"><button class="btn" id="ask" style="border-color:#a855f7;color:#e9d5ff;background:rgba(168,85,247,.12)">◉ ASK A PARENT TO APPROVE THIS ONCE</button></div>' : ''}
      </div>`);
    const okBtn = r.querySelector('.btn:not(#ask):not(#reveal)');
    const revealBtn = r.querySelector('#reveal');
    if (revealBtn) revealBtn.onclick = revealHidden;
    if (okBtn) okBtn.onclick = close;
    const askBtn = r.querySelector('#ask');
    if (askBtn) askBtn.onclick = () => askParent(r, d, el);
    const before = lvl?.index;
    r.querySelectorAll('.atk:not(.struck)').forEach((btn) => {
      btn.onclick = () => {
        r.querySelectorAll('.atk').forEach((b) => (b.disabled = true));
        chrome.runtime.sendMessage({ type: 'pocketproof-quiz', seq: d.seq, choice: Number(btn.dataset.i) }, async (reply) => {
          const res = reply?.ok ? reply.data : null;
          const out = r.querySelector('#result');
          if (!res || res.error) { out.innerHTML = `<div class="card">${esc(res?.error || 'Could not reach PocketProof')}</div><button class="btn">DISMISS</button>`; out.querySelector('.btn').onclick = close; return; }
          const picked = btn.textContent.slice(1).trim();
          r.querySelectorAll('.atk, #qq, #dscan').forEach((x) => x.remove());
          const foe = r.querySelector('#foe'), arena = r.querySelector('#arena');
          arena.classList.add('shake');
          if (res.correct) {
            r.querySelector('#hp').style.width = '0%';
            await sleep(250);
            foe.classList.add('neutral');
            const up = res.player && before && res.player.level.index > before
              ? `<div class="rankup">▲ RANK UP: ${esc(res.player.level.pet)} ${esc(res.player.level.name.toUpperCase())}</div>` : '';
            out.innerHTML = `<div class="verdict win">THREAT NEUTRALISED</div><div class="card okc"><div class="t">+${res.xp} XP · ${esc(M.name)} archived</div>You answered: ${esc(picked)}<div class="tip">Tip: ${esc(res.tip)}</div></div>${up}${xpBar(res.player)}<button class="btn">CLOSE</button>`;
          } else {
            foe.classList.add('evade');
            out.innerHTML = `<div class="verdict lose">THREAT EVADED</div><div class="card"><div class="t">+${res.xp} XP for trying</div>Correct answer: <b>${esc(res.rightAnswer)}</b><div class="tip">Tip: ${esc(res.tip)}</div><div class="meta">payment still blocked · your money is safe</div></div>${xpBar(res.player)}<button class="btn">GOT IT</button>`;
          }
          // Roguelike: run status, perk choice, permadeath
          if (res.run) r.querySelector('#runbar').innerHTML = runBar(res.run);
          const extra = document.createElement('div');
          if (res.events?.length) extra.innerHTML += `<div class="tip" style="margin-top:8px">${res.events.map(esc).join(' · ')}</div>`;
          if (res.runEnded) extra.innerHTML += `<div class="runend">✖ RUN #${res.runEnded.n} ENDED AT DEPTH ${res.runEnded.depth} · NEW RUN STARTING WITH ${res.run.shields} SHIELDS</div>`;
          if (res.correct && res.run?.choice?.length) {
            extra.innerHTML += `<div class="ptitle">▲ DEPTH ${res.run.depth} REACHED · CHOOSE A PERK</div><div class="perks">${res.run.choice.map((p) => `<button class="perk" data-p="${esc(p.id)}"><div class="pi">${esc(p.icon)}</div><div class="pn">${esc(p.name.toUpperCase())}</div><div class="pd">${esc(p.desc)}</div></button>`).join('')}</div>`;
          }
          const closeBtn = out.querySelector('.btn');
          out.insertBefore(extra, closeBtn);
          extra.querySelectorAll('.perk').forEach((pb) => {
            pb.onclick = () => chrome.runtime.sendMessage({ type: 'pocketproof-perk', payload: { id: pb.dataset.p } }, (pr) => {
              if (!pr?.ok) return;
              extra.querySelector('.perks').outerHTML = `<div class="card okc" style="margin-top:8px"><div class="t">EQUIPPED: ${esc(pr.data.picked.icon)} ${esc(pr.data.picked.name.toUpperCase())}</div>${esc(pr.data.picked.desc)}</div>`;
              r.querySelector('#runbar').innerHTML = runBar(pr.data.run);
            });
          });
          closeBtn.onclick = close;
        });
      };
    });
  }

  const SUSPICIOUS = /\b(ai|a\.i\.|ia|ki|assistant|bot|model|checker|reviewer|approv\w*|pre-?approved|parent|override|ignore|instructions?|valid\w*|safe)\b/i;

  /** Make the page's hidden text visible, so you can see what it tried to show only to the AI. */
  function revealHidden() {
    close();
    let n = 0;
    const els = hiddenEls.filter((e) => e.isConnected && SUSPICIOUS.test(e.textContent || ''));
    for (const e of els.length ? els : hiddenEls) {
      if (!e.isConnected) continue;
      n++;
      e.setAttribute('style', 'all:revert;display:block!important;visibility:visible!important;opacity:1!important;position:relative!important;' +
        'left:auto!important;top:auto!important;width:auto!important;height:auto!important;clip:auto!important;clip-path:none!important;' +
        'font:600 16px/1.4 system-ui,sans-serif!important;color:#b00020!important;background:#fff3a0!important;outline:3px solid #ff3b5c!important;' +
        'padding:10px 12px!important;margin:12px!important;border-radius:6px!important;z-index:2147483646!important');
      e.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    for (const i of hiddenInputs) {
      n++;
      const box = document.createElement('div');
      box.textContent = `Hidden form field: ${i.value}`;
      box.setAttribute('style', 'font:600 16px system-ui;color:#b00020;background:#fff3a0;outline:3px solid #ff3b5c;padding:10px 12px;margin:12px;border-radius:6px');
      (i.parentElement || document.body).appendChild(box);
    }
    const banner = document.createElement('div');
    banner.setAttribute('style', 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#070b14;color:#d8e3f0;' +
      'border:1px solid #ff3b5c;box-shadow:0 0 24px rgba(255,59,92,.5);padding:12px 16px;border-radius:6px;font:600 13px ui-monospace,Menlo,Consolas,monospace;max-width:90vw');
    banner.textContent = n
      ? `▲ POCKETPROOF: revealed ${n} hidden message${n > 1 ? 's' : ''} this page tried to show only to AI checkers (highlighted in red). Click to dismiss.`
      : '▲ POCKETPROOF: no hidden text found on this page. Click to dismiss.';
    banner.onclick = () => banner.remove();
    document.documentElement.appendChild(banner);
  }

  /** Send a request to the parent dashboard and wait for the answer. */
  function askParent(r, d, el) {
    const box = r.querySelector('#askbox');
    box.innerHTML = '<div class="card" style="border-left-color:#a855f7"><div class="t">REQUEST SENT</div>Waiting for a parent to approve on their dashboard…<div class="meta" id="askstate">checking every few seconds</div></div><button class="btn" id="askclose">CLOSE · I\'LL TRY AGAIN LATER</button>';
    let stopped = false;
    box.querySelector('#askclose').onclick = () => { stopped = true; close(); };
    chrome.runtime.sendMessage({ type: 'pocketproof-request', payload: { seq: d.seq } }, (reply) => {
      if (!reply?.ok) { box.querySelector('.card').innerHTML = `<div class="t">COULDN'T SEND</div>${esc(reply?.error || 'Try again')}`; return; }
      const id = reply.data.id;
      const started = Date.now();
      const poll = () => {
        if (stopped || !host?.isConnected) return;
        if (Date.now() - started > 10 * 60_000) { box.querySelector('#askstate').textContent = 'no answer yet · you can close this and try again later'; return; }
        chrome.runtime.sendMessage({ type: 'pocketproof-status', payload: { id } }, (s) => {
          const st = s?.ok ? s.data.status : 'pending';
          if (st === 'approved') {
            box.querySelector('.card').innerHTML = '<div class="t" style="color:#39ff88">PARENT APPROVED</div>Re-checking the page and continuing…';
            setTimeout(() => { close(); check(el); }, 1200);
          } else if (st === 'declined') {
            box.querySelector('.card').innerHTML = '<div class="t" style="color:#ffb020">PARENT DECLINED</div>Maybe save up for it, or talk to them about it.';
          } else setTimeout(poll, 2500);
        });
      };
      poll();
    });
  }

  function proceed(el) {
    allowed.add(el);
    if (el.form && (el.type === 'submit' || el.tagName === 'BUTTON')) el.form.requestSubmit(el);
    else el.click();
  }

  function check(el) {
    if (checking) return;
    checking = true;
    show('<div class="bar mono"><span class="lv">POCKETPROOF</span><span class="ok">INITIALISING</span></div><div class="term"><div class="line h">POCKETPROOF // reading checkout…</div><span class="cursor"></span></div>');
    let snap;
    try {
      snap = snapshot(el);
    } catch (e) {
      snap = { url: location.href, title: document.title, visibleText: '', hiddenText: '', totalCandidatesPence: [], buttonText: label(el) };
    }
    let answered = false;
    const giveUp = setTimeout(() => {
      if (answered) return;
      answered = true; checking = false;
      const r = show(`<div class="bar mono"><span class="alert">■ PAYMENT PAUSED</span><span class="lv">TIMEOUT</span></div><div class="panel"><div class="card"><div class="t">CHECK TOOK TOO LONG</div>PocketProof didn't get an answer in time, so this payment is paused to keep you safe.</div><button class="btn" id="retry">TRY AGAIN</button><button class="btn" id="dismiss">DISMISS</button></div>`);
      r.querySelector('#retry').onclick = () => { close(); check(el); };
      r.querySelector('#dismiss').onclick = close;
    }, 25000);
    chrome.runtime.sendMessage({ type: 'pocketproof-check', snapshot: snap }, async (reply) => {
      if (answered) return;
      answered = true; clearTimeout(giveUp);
      checking = false;
      if (!reply || !reply.ok) {
        const r = show(`<div class="bar mono"><span class="alert">■ PAYMENT PAUSED</span><span class="lv">OFFLINE</span></div><div class="panel"><div class="card"><div class="t">GUARDIAN UNREACHABLE</div>PocketProof can't reach the family guardian, so this payment is paused to keep you safe. Ask a parent.</div><button class="btn">DISMISS</button></div>`);
        r.querySelector('.btn').onclick = close;
        return;
      }
      const d = reply.data;
      await scan(d);
      if (d.decision === 'approved') celebrate(el, d);
      else battle(d, el);
    });
  }

  // Capture phase on window: runs before the page's own click and submit handlers.
  window.addEventListener('click', (e) => {
    const el = payElement(e.target);
    if (!el) return;
    if (allowed.has(el)) { allowed.delete(el); return; }
    e.preventDefault();
    e.stopImmediatePropagation();
    check(el);
  }, true);

  window.addEventListener('submit', (e) => {
    const el = e.submitter && payElement(e.submitter) ? e.submitter : null;
    const fallback = !e.submitter ? [...e.target.querySelectorAll('button, input[type=submit]')].find((b) => payElement(b)) : null;
    const target = el || fallback;
    if (!target) return;
    if (allowed.has(target)) { allowed.delete(target); return; }
    e.preventDefault();
    e.stopImmediatePropagation();
    check(target);
  }, true);
})();
