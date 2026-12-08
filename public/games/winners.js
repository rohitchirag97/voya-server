// Top winners for the single-player games (Lucky Slots, Roulette, Mahjong Tiles). A page loads this file and calls
// voyaWinners(socket, 'SLOT' | 'ROULETTE' | 'MAHJONG'): a trophy button joins its header and opens a sheet with
// today's and this month's biggest winners (server: "instant:winners"). It uses the page's own .panel sheet style.
window.voyaWinners = (socket, game) => {
  const css = document.createElement('style');
  css.textContent = `
  .w-tabs { display: flex; gap: 6px; }
  .w-tabs button { flex: 1; border: 0; border-radius: 99px; padding: 8px 0; font: 700 12.5px system-ui, sans-serif; background: rgba(255,255,255,.1); color: #fff; }
  .w-tabs button[aria-selected="true"] { background: #ffd36b; color: #3a2400; }
  .w-sum { font-size: 11.5px; opacity: .7; }
  .w-list { list-style: none; margin: 0; padding: 0; overflow-y: auto; flex: 1; min-height: 0; }
  .w-row { display: flex; align-items: center; gap: 10px; padding: 8px 4px; border-top: 1px solid rgba(255,255,255,.08); font-size: 13px; font-weight: 700; }
  .w-row.me { background: rgba(255,211,107,.12); border-radius: 10px; }
  .w-rank { width: 26px; text-align: center; font-weight: 900; opacity: .8; }
  .w-rank.top { font-size: 17px; opacity: 1; }
  .w-av { width: 34px; height: 34px; border-radius: 50%; flex: none; background: #555 center/cover no-repeat; display: flex; align-items: center; justify-content: center; font-size: 13px; font-weight: 900; }
  .w-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .w-won { color: #4be08a; font-weight: 900; } .w-won.zero { color: rgba(255,255,255,.45); }
  .w-empty { padding: 24px 0; text-align: center; opacity: .6; font-size: 13px; }`;
  document.head.append(css);

  const btn = document.createElement('button');
  btn.className = 'ghost'; btn.setAttribute('aria-label', 'Top winners');
  btn.innerHTML = '<svg class="i" viewBox="0 0 24 24"><path d="M8 4h8v5a4 4 0 0 1-8 0V4z"/><path d="M8 6H5a2 2 0 0 0 2 3.5M16 6h3a2 2 0 0 1-2 3.5M12 13v4M9 20h6M10 17h4"/></svg>';
  const header = document.querySelector('header');
  header.insertBefore(btn, header.querySelector('.spacer')?.nextSibling ?? null);

  const panel = document.createElement('div');
  panel.className = 'panel'; panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', 'Top winners');
  panel.innerHTML = `<div class="panel-head"><h2>🏆 Top winners</h2><button class="ghost" aria-label="Close"><svg class="i"><use href="#i-close"/></svg></button></div>
    <div class="w-tabs" role="tablist"><button role="tab" data-p="day" aria-selected="true">Today</button><button role="tab" data-p="month" aria-selected="false">This month</button></div>
    <div class="w-sum"></div><ol class="w-list"></ol><ol class="w-list w-mine" style="flex:none"></ol>`;
  document.body.append(panel);

  const $ = (s) => panel.querySelector(s);
  const num = (n) => Math.round(n).toLocaleString('en-IN');
  let period = 'day';

  function row(u, mine) {
    const li = document.createElement('li'); li.className = 'w-row' + (mine ? ' me' : '');
    const rank = document.createElement('span'); rank.className = 'w-rank' + (u.rank <= 3 ? ' top' : '');
    rank.textContent = ['🥇', '🥈', '🥉'][u.rank - 1] || u.rank;
    const av = document.createElement('span'); av.className = 'w-av';
    if (u.avatarUrl) av.style.backgroundImage = `url("${encodeURI(u.avatarUrl)}")`; else av.textContent = (u.displayName || '?').slice(0, 1).toUpperCase();
    const name = document.createElement('span'); name.className = 'w-name'; name.textContent = mine ? `${u.displayName || 'You'} (you)` : u.displayName || 'Someone';
    const won = document.createElement('span'); won.className = 'w-won' + (u.won ? '' : ' zero'); won.textContent = num(u.won);
    li.append(rank, av, name, won);
    return li;
  }

  async function load() {
    const asked = period;
    $('.w-sum').textContent = 'Loading…'; $('.w-list').innerHTML = ''; $('.w-mine').innerHTML = '';
    const r = await socket.timeout(8000).emitWithAck('instant:winners', { game, period: asked }).catch(() => null);
    if (asked !== period) return;
    if (!r?.ok) return void ($('.w-sum').textContent = 'Could not load the winners');
    const d = r.data, resets = new Date(d.resetsAt);
    $('.w-sum').textContent = `${d.players} player${d.players === 1 ? '' : 's'} · ranked by coins won · ` +
      (asked === 'month' ? `resets on ${resets.toLocaleDateString([], { day: 'numeric', month: 'short' })}` : 'resets at midnight');
    const meId = d.me?.userId;
    if (!d.rows.length) $('.w-list').innerHTML = `<li class="w-empty">Nobody has played ${asked === 'month' ? 'this month' : 'today'} yet</li>`;
    d.rows.forEach((u) => $('.w-list').append(row(u, u.userId === meId)));
    if (d.me && !d.rows.some((u) => u.userId === meId)) $('.w-mine').append(row(d.me, true));
  }

  panel.querySelectorAll('[data-p]').forEach((b) => (b.onclick = () => {
    period = b.dataset.p;
    panel.querySelectorAll('[data-p]').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
    load();
  }));
  btn.onclick = () => { panel.classList.add('show'); load(); };
  $('.panel-head button').onclick = () => panel.classList.remove('show');
};
