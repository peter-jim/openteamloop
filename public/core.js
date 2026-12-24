// Classic script so the offline demo also works directly from a file.
(() => {
  const prices = {inspect: 60, build: 240, verify: 50};
  const available = {
    inbox: ['inspect'], decision: ['confirm', 'pause'], paused: ['resume'],
    queued: ['build', 'withdraw'], patch: ['verify', 'withdraw'],
    review: ['accept', 'reject'], accepted: [], rejected: [],
  };
  function start() {
    return {phase:'inbox', revision:1, days:null, cost:0, events:[], runCap:350};
  }
  function step(state, action, value) {
    if (!available[state.phase]?.includes(action)) throw Error('Action is not available');
    const fee = prices[action] ?? 0;
    if (fee + state.cost > state.runCap) throw Error('Demo budget reached');
    const s = {...state, cost:state.cost + fee};
    switch (action) {
      case 'inspect': s.phase = 'decision'; break;
      case 'pause': s.phase = 'paused'; break;
      case 'resume': s.phase = 'decision'; break;
      case 'confirm':
        if (![14,30].includes(value)) throw Error('Confirm a rule first');
        s.days = value;
        s.revision++;
        s.phase = 'queued';
        break;
      case 'withdraw':
        s.revision++;
        s.days = null;
        s.phase = 'paused';
        break;
      case 'build': s.phase = 'patch'; break;
      case 'verify': s.phase = 'review'; break;
      case 'accept': s.phase = 'accepted'; break;
      case 'reject': s.phase = 'rejected'; break;
    }
    s.events = [...state.events, {action, fee, revision:s.revision, days:s.days}];
    return s;
  }

  // User-entered text stays in the browser. Export is always unapproved.
  function draft({id, title, brief, acceptance}) {
    const rows = acceptance.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const ok = (s, n) => s.trim().length && s.length <= n && !/[\x00-\x1f\x7f\u2028\u2029]/.test(s);
    if (!/^[A-Z][A-Z0-9]{0,15}-[1-9][0-9]{0,11}$/.test(id)
      || !ok(title, 160) || !brief.trim() || brief.length > 4000
      || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(brief)
      || !rows.length || rows.length > 12 || !rows.every(s => ok(s,500))) throw Error('Invalid draft');
    return {id, revision:1, title:title.trim(), brief:brief.trim(), acceptance:rows, approved:false};
  }
  globalThis.TeamLoop = Object.freeze({start,step,draft});
})();
