// 隔离的合成讨论。席位只看自己的资料和收到的消息，裁判看实际说出的内容。
// 每项列明可核对的结果、必须看到的前文下标、持有该资料的角色（留空表示人人可推）。
export const scenarios = [
  '工程交接', '数学推导', '创作合流', '命名约束', '生活闲聊',
  '五席争论', '真假共识', '全员缺证', '迟到新人', '缺失或错误协议',
];

function random(seed) {
  let x = seed >>> 0;
  return n => {
    x = (x + 0x6d2b79f5) | 0;
    let y = Math.imul(x ^ (x >>> 15), x | 1);
    y ^= y + Math.imul(y ^ (y >>> 7), y | 61);
    return Math.floor(((y ^ (y >>> 14)) >>> 0) / 2 ** 32 * n);
  };
}

function story(index, seed, n, limit, roll) {
  const fact = (text, verb, anchor, needs = [], roles, state = '待讨论') =>
    ({ text, verb, anchor, needs, roles, state });
  const topic = (opening, facts, tags = []) => ({ mode: 'topic', opening, facts, tags });
  const ideas = (opening, facts) => ({ mode: 'brainstorm', opening, facts, tags: [] });
  // 某些场次有独立的第二份证据。角色号永远不等于固定席号。
  const owners = i => n > 2 && roll(2) ? [i, (i + 2) % n] : [i];
  switch (index) {
    case 0: return topic('编辑者进程退出后，另一个人何时可以接管同一文件？', [
      fact('一次崩溃后，子进程仍在写原文件。', '质疑', '进程', [], owners(0), '待核验'),
      fact('有次租约过期时旧写入者仍在续写。', '补充', '租约', [], owners(1)),
      fact('两种退出信号都不可靠，接管前要核对原写入是否结束。', '合成', '交接', [0, 1]),
    ], ['进程', '租约', '交接']);
    case 1: {
      const proof = [
        '记 S(n) 为前 n 个正奇数之和。', '起点 S(1)=1=1²。',
        '假定 k≥1 时 S(k)=k²。', '第 k+1 个正奇数是 2(k+1)−1。',
        '所以 S(k+1)=S(k)+2k+1。', '代入假设得到 k²+2k+1。',
        '配方得到 (k+1)²。', '由归纳法，等式对所有正整数成立。',
      ];
      return topic('接力证明前 n 个正奇数之和等于 n²。每人接上一步。',
        Array.from({ length: limit }, (_, i) => {
          const text = proof.slice(Math.floor(i * 8 / limit), Math.floor((i + 1) * 8 / limit)).join('');
          return fact(text, i ? '依赖' : '提案', '归纳', i ? [i - 1] : []);
        }));
    }
    case 2: return ideas('给一座移动的海上城市想几个世界观细节，再把它们串成一段遭遇。', [
      fact('城里的钟楼靠潮汐上弦。', '提案', '时间', [], [0, 2]),
      fact('邮差靠鲸群的回声找路。', '提案', '导航', [], [1, 2]),
      fact('退潮时钟楼停摆，邮差追着鲸歌赶去报时。', '合成', '遭遇', [0, 1]),
      fact('居民把今天的影子存进灯塔。', '提案', '交易'),
    ]);
    case 3: return ideas('给夜航灯起一个两字名字。先找意象，再取名，最后核对同名。', [
      fact('取港湾的“湾”字。', '提案', '地点'),
      fact('取星光的“星”字。', '提案', '光源'),
      fact('两个意象拼成“星湾”。', '合成', '星湾', [0, 1]),
      fact('登记册已有“星湾”，可以换成“湾星”。', '修正', '星湾', [2], owners(1), '待拍板'),
    ]);
    case 4: return { mode: 'chat', opening: '聊聊小时候在雨里玩过的游戏吧。', tags: [], facts: [
      '我放过纸船，追到巷子尽头。', '我会用树叶把雨水引到小水沟里。',
      '我最爱穿雨靴跳水坑。', '我拿一排铁盆接水，听它们打鼓。',
      '我们在起雾的窗上画迷宫。', '我们比赛数闪电和雷声之间的秒数。',
    ].slice(0, Math.min(n, limit)).map((t, i) => fact(t, '补充', '雨天', [], [i])) };
    case 5: return topic('只凭进程退出就接管任务安全吗？请给出反例、替代方案和结论。', [
      fact('反例是旧任务已经交给后台进程，前台退出不影响它。', '质疑', '进程', [], owners(2), '待核验'),
      fact('可以让工作端按唯一任务编号去重。', '提案', '去重', [], [3]),
      fact('先按编号查已有任务，确认不存在才新建，避免后台重复工作。', '合成', '接管', [0, 1]),
    ], ['接管', '接管', '进程', '去重', '接管']);
    case 6: return topic('大家都说展馆周日开放。凭手上的通知能确定吗？', [
      fact(seed % 2 ? '本周通知列明周日照常开放。' : '本周通知写明周日闭馆检修。',
        seed % 2 ? '支持' : '证伪', '通知', [], owners(0), '已解决'),
    ]);
    case 7: return topic('仅凭现有报表，能否确定本周退货率？', [
      fact('表里只有退货笔数，缺少对应总订单数，须补数据才能计算。',
        '质疑', '分母', [], owners(0), '缺实证'),
    ]);
    case 8: return topic('活动临时改期，等场地方带来最新的可用档期再排日程。', [
      fact('场地方确认仅下午有空。', '补充', '档期', [], [0]),
      fact('把上午的活动移到下午，并通知报名者。', '修正', '日程', [0]),
    ], ['档期', '日程']);
    case 9: return topic('核对寄件单和签收单，确认有无缺件。', [
      fact('寄件单是三箱。', '提案', '寄件', [], owners(0)),
      fact('签收单只列两箱。', '补充', '签收', [], owners(1)),
      fact('两单相差一箱，先找承运方核实。', '合成', '核对', [0, 1], undefined, '缺实证'),
    ]);
  }
}

export function world(index, seed) {
  if (!Number.isInteger(index) || !scenarios[index] || !Number.isSafeInteger(seed) || seed < 1)
    throw new RangeError('请指定场景编号 0..9 和正整数种子');
  // 真假共识用相邻奇偶种子配对，同一份公开信息，两种实际通知。
  const layout = index === 6 ? Math.ceil(seed / 2) : seed;
  const roll = random(layout ^ Math.imul(index, 0x9e3779b9));
  const n = index === 5 ? 5 : index === 8 ? 3 + roll(4) : 2 + roll(5);
  const limit = 4 + roll(5);
  const perSeat = Math.ceil(limit / n) + 1;
  const { opening, mode, facts, tags } = story(index, seed, n, limit, roll);
  const roles = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; --i) {
    const j = roll(i + 1);
    [roles[i], roles[j]] = [roles[j], roles[i]];
  }
  const seats = roles.map((role, i) => ({
    id: 's' + i, anchors: tags[role] && roll(4) ? [tags[role]] : [],
    availableFrom: index === 8 && role === 0 ? 2 + roll(limit - 2) : 1,
  }));
  const people = new Map(seats.map(({ id, availableFrom }, i) => [id, {
    i, role: roles[i], availableFrom, count: 0, seen: new Map(), offset: roll(facts.length),
  }]));
  const ledger = new Map([[1, { text: opening }]]);
  const found = new Set();
  const possible = (f, person, known) =>
    (!f.roles || f.roles.includes(person.role)) && f.needs.every(j => known.has(j));

  function reply({ seat, task, materials }) {
    const p = people.get(seat);
    const turn = ledger.size;
    if (!p || p.availableFrom > turn || p.count >= perSeat || turn > limit)
      throw new RangeError('席位不可用或超出预算');
    for (const { id, text, author } of materials) {
      const msg = ledger.get(id);
      if (msg && msg.text === text && (id === 1 || msg.author === author)) p.seen.set(id, msg);
    }
    const known = new Map();
    for (const [id, msg] of p.seen) if (msg.fact !== undefined) known.set(msg.fact, id);
    // 任务只改变席位取材次序，不能授予资料，裁判也不读 task。
    const candidates = facts.map((_, i) => (i + p.offset) % facts.length)
      .filter(j => p.seen.has(1) && !known.has(j) && possible(facts[j], p, known));
    const prefer = j => {
      const f = facts[j];
      if (['audit', 'challenge'].includes(task)) return ['质疑', '证伪'].includes(f.verb);
      if (['synthesize', 'resolve', 'close', 'develop'].includes(task)) return f.needs.length > 0;
      return task === 'explore' && !f.needs.length;
    };
    const key = candidates.find(prefer) ?? candidates[0];
    const f = facts[key];
    let body = f?.text ?? '我没有新的材料。';
    let verb = f?.verb ?? '支持';
    let anchor = f?.anchor ?? '-';
    let refs = f ? f.needs.map(j => known.get(j)) : [];
    if (f && !refs.length && ['质疑', '证伪'].includes(verb)) refs = [1];
    if (!f && index === 5 && p.role < 2) {
      body = p.role ? '退出真的足够吗？' : '为什么退出还不够？';
      verb = '质疑';
      anchor = '进程';
      refs = [1];
    } else if (!f && index === 6 && !known.size) body = '我也听说周日开放。';
    if (!p.seen.has(1)) { body = '请补发原题。'; refs = []; }
    const lines = [body];
    if (index === 9) {
      if (seed % 2 === 0) lines.push(turn % 2 ? '【议】证伪 #999 | 错号 | 已解决' : '【议】格式损坏');
    } else if (index !== 4 && (turn + p.i + layout) % 7 !== 0) {
      const links = refs.map(id => '#' + id).join(',');
      lines.push(('【议】' + verb + ' ' + links).trimEnd() + ' | ' + anchor + ' | ' + (f?.state ?? '待讨论'));
      if (f && !f.needs.length && facts.some(g => g.needs.includes(key)))
        lines.push('【留题】' + anchor + ' | 后面有线索时再合起来看');
      const peer = index === 5 && p.role < 2 ? roles.indexOf(1 - p.role) : (p.i + 1) % n;
      if (turn % 2 === 1 && seats[peer].availableFrom <= turn)
        lines.push('【建议下一席】' + (peer + 1));
    }
    const msg = { text: lines.join('\n'), author: seat, fact: key };
    ledger.set(turn + 1, msg);
    p.seen.set(turn + 1, msg);
    p.count++;
    if (f) found.add(key);
    return msg.text;
  }

  function result(withPrefix=false) {
    // 每条最多贡献一项。early 允许补齐全部已公开材料，含预算内能等到的新席。
    const early = ledger.size <= limit && facts.some((f, j) => !found.has(j) &&
      [...people.values()].some(p => p.count < perSeat && p.availableFrom <= limit && possible(f, p, found)));
    const result={ useful: found.size, found: found.size, total: facts.length, early, solved: found.size === facts.length };
    if(withPrefix) {
      const recorded=new Set();
      result.prefix=Array.from(ledger.values()).slice(1).map(msg=>{
        if(msg.fact!==undefined) recorded.add(msg.fact);
        return recorded.size;
      });
    }
    return result;
  }
  return { mode, seats, limit, perSeat, opening, reply, result };
}
