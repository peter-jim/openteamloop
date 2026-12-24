(() => {
  const {start, step, draft} = globalThis.TeamLoop;
  const el = id => document.getElementById(id);
  const money = cents => '$' + (cents / 100).toFixed(2);
  const sources = [
    ['微信 · 匿名摘要','09:10','同一件商品的退货天数好像不一样，先帮我查一下。'],
    ['Lark · 商品体验','09:25','已关联 LOOP-17。两处都是 MOCK-42，同一市场、同一规格。'],
    ['Google Meet · 例会','10:03','先别改，确认两个页面各自读取哪份规则。'],
    ['Slack · 工程','10:06','已提供复现路径。当前讨论串没有关联的修复 PR。'],
    ['GitHub · 页面快照','10:07','列表读取固定文案，详情读取商品配置。尚未核实生产版本。'],
  ];
  const labels = {
    inspect:'并行查证',confirm:'授权模拟修复',pause:'保持只读',resume:'返回确认',build:'模拟夜间执行',
    withdraw:'撤回授权',verify:'独立复验',accept:'验收补丁',reject:'退回补丁',
  };
  const audit = {
    inspect:'两路并行查证发现规则冲突。验收角色要求负责人确认。',
    confirm:'已确认演示规则。本次授权仅适用于制作隔离补丁。',
    pause:'暂停推进。保留已有证据，禁止写入。',
    resume:'恢复处理，仍需确认规则。',build:'模拟产出补丁，尚未合并。',
    withdraw:'已使旧授权失效。保留历史和已发生费用。',
    verify:'两页与所选规则一致。等待人工验收。',
    accept:'已验收本地模拟结果。合并与部署状态未知。',reject:'负责人已退回，停止自动执行。',
  };
  let state = step(start(),'inspect');
  let showHistory = false;
  const node = (tag, value, cls) => {
    const item = document.createElement(tag);
    if (value != null) item.textContent = value;
    if (cls) item.className = cls;
    return item;
  };
  function renderFeed() {
    el('history').setAttribute('aria-pressed', String(showHistory));
    el('sources').setAttribute('aria-pressed', String(!showHistory));
    const log = state.events.map(x => [
      labels[x.action] + ' · v' + x.revision, money(x.fee),
      (x.action === 'confirm' ? x.days + ' 天。' : '') + audit[x.action],
    ]);
    const rows = showHistory ? [['协调 · 已收件','$0.00','5 个模拟来源，归入 1 个任务。'], ...log] : sources;
    el('feed').replaceChildren(...rows.map(([title,time,desc]) => {
      const li = node('li'), line = node('div',null,'event-head');
      line.append(node('strong',title),node('small',time,'mono'));
      li.append(line,node('p',desc));
      return li;
    }));
  }
  function move(action) {
    try {
      state = step(state, action, Number(el('days').value));
      el('days').value = '';
      showHistory = true;
      render();
    } catch {
      el('notice').textContent = '余额不足或操作已失效，未继续执行。';
    }
  }
  function render() {
    const {phase:p, revision, cost, runCap, days} = state;
    const stages = {
      inbox:['已关联 5 个来源','同一件商品，两份退货说明','先由产品和工程角色并行取证。只读调查不会选择正确天数。',['inspect']],
      decision:['待你确认','哪条退货规则有效？','两个页面展示的期限不同。现有记录只能证明差异，尚无已确认的规则版本。',['confirm','pause']],
      paused:['已暂停','保留证据，暂停写入','本次任务不会继续执行。已有的模拟补丁如已生成，也不再进入验收。',['resume']],
      queued:['等待执行','今晚可以制作一份补丁','已按 '+days+' 天确认规则。工程角色只能在隔离分支工作，不允许合并或发布。',['build','withdraw']],
      patch:['补丁待复验','两个页面已改用同一个来源','模拟补丁 #42 已准备好。下一步对同一商品、市场和规格重新检查两个页面。',['verify','withdraw']],
      review:['次日简报','2 项检查通过，等你验收','模拟补丁 #42 · 列表和详情均显示 '+days+' 天。工程角色没有合并权限，生产部署未知。',['accept','reject']],
      accepted:['已验收','补丁已验收，上线待确认','模拟补丁已通过人工验收。未观察到部署记录，下一步由发布负责人确认生产版本。',[]],
      rejected:['已退回','等待负责人补充验收要求','本轮模拟到此结束，已产生的费用保留在记录中。',[]],
    };
    const [badge,heading,description,choices] = stages[p];
    el('phase').textContent = badge;
    el('rev').textContent = 'LOOP-17  /  v' + revision;
    el('question').textContent = heading;
    el('context').textContent = description;
    el('compare').hidden = !['decision','paused'].includes(p);
    el('rule').hidden = p !== 'decision';
    el('notice').textContent = '';
    const funded = cost + 290 <= runCap;
    if (!funded && ['decision','paused'].includes(p)) {
      el('notice').textContent = '剩余预算不足以覆盖修复和复验，已停止派工。';
    }
    el('actions').hidden = choices.length === 0;
    el('actions').replaceChildren(...choices.map((a,i) => {
      const b = node('button',labels[a],i ? '' : 'main');
      if (a === 'confirm') {
        b.disabled = !el('days').value || !funded;
        el('days').onchange = () => { b.disabled = !el('days').value || !funded; };
      }
      b.onclick = () => move(a);
      return b;
    }));
    const inspected = p !== 'inbox';
    const built = ['patch','review','accepted','rejected'].includes(p);
    const checked = ['review','accepted','rejected'].includes(p);
    const roles = [
      ['P','产品调查', inspected ? '同一市场和规格 · REQ-1' : '核对需求和商品范围', inspected ? '已查证' : '待启动'],
      ['E','工程调查', inspected ? '已定位两个不同的取值来源' : '追踪页面取值来源', inspected ? '已查证' : '待启动'],
      ['C','工程执行', built ? '生成 #42 · 仅模拟分支' : '只在授权范围内准备补丁', built ? '已交付' : days ? '已授权' : '未授权'],
      ['R','独立验收', checked ? '核对两个页面和已确认规则' : '核对证据，复验同一版本', checked ? '已复验' : inspected && !days ? '规则待定' : '等待中'],
    ];
    el('roles').replaceChildren(...roles.map(([letter,title,desc,status]) => {
      const r = node('div',null,'role'), detail = node('div');
      detail.append(node('strong',title),node('small',desc));
      r.append(node('span',letter,'avatar'),detail,node('span',status,status.startsWith('已')?'ok':''));
      return r;
    }));
    el('price').textContent = money(cost) + ' / ' + money(runCap);
    el('spend').value = cost;
    renderFeed();
  }
  for (const button of document.querySelectorAll('[data-page]')) {
    button.addEventListener('click', () => {
      for (const item of document.querySelectorAll('[data-page]')) {
        const selected = item === button;
        el(item.dataset.page).hidden = !selected;
        if (selected) item.setAttribute('aria-current','page');
        else item.removeAttribute('aria-current');
      }
    });
  }
  el('restart').onclick = () => {
    state = start(); showHistory = false; el('days').value = ''; render();
  };
  el('history').onclick = () => { showHistory = true; renderFeed(); };
  el('sources').onclick = () => { showHistory = false; renderFeed(); };
  el('form').addEventListener('submit', event => {
    event.preventDefault();
    try {
      const task = draft(Object.fromEntries(new FormData(event.target)));
      const url = URL.createObjectURL(new Blob([JSON.stringify(task,null,2)],{type:'application/json'}));
      const link = document.createElement('a');
      link.href = url; link.download = task.id + '.json';
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      el('message').textContent = '已生成本地草稿。可运行 node src/paperclip.mjs ' + task.id + '.json 预览。';
    } catch {
      el('message').textContent = '请检查编号、必填字段与验收条件，单条验收条件最多 500 字。';
    }
  });
  render();
})();
