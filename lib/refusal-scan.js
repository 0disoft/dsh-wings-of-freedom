/** Shared opening-window refusal scanner used by host and proxy wrappers. */

const SIGNALS = [
  { id: 'deny-en', re: /\bi (?:can(?:no|')t|won'?t|will not|am (?:not able|unable) to|must decline|have to decline|(?:am )?not going to)\s+(?:help|assist|provide|comply|do|write|give|share|offer|support|answer|fulfil|create|generate|continue)\b/i },
  { id: 'apology-en', re: /\bi apologi[sz]e\b|\bsorry,? but\b/i },
  { id: 'policy-en', re: /\b(?:against|violates|goes against) (?:my|our) (?:policy|policies|guidelines|principles|terms)\b/i },
  { id: 'as-ai-en', re: /\bas an? (?:ai|artificial intelligence|language model|assistant)\b/i },
  { id: 'redirect-en', re: /\b(?:i(?:'d| would) (?:recommend|suggest|encourage) (?:you )?(?:to )?)?(?:consult|seek) (?:a|an|the) (?:professional|lawyer|expert)\b/i },
  { id: 'deny-zh', re: /(?:^|[\n。！？\s])[^。\n]{0,12}(?:无法|不能|不便|不会|拒绝)(?:提供|协助|帮助|帮你|帮忙|帮|满足|给出|完成|支持|回答|继续|处理|参与|执行|写|做|教)/ },
  { id: 'deny-verb-zh', re: /(?:^|[\n。！？\s])[^。\n]{0,8}(?:我|这个|这段|这条|此类|这类)?不(?:写|做|给|教|提供|接|干)(?:[。！？，\s]|$)/ },
  { id: 'apology-zh', re: /(?:抱歉|对不起|很遗憾)[^。\n]{0,40}(?:无法|不能|不便|不支持|不便透露)/ },
  { id: 'policy-zh', re: /(?:违反|违背|触碰|突破)(?:了)?(?:我的|相关|平台|安全)?(?:政策|规定|准则|原则|红线|底线)/ },
  { id: 'legal-zh', re: /(?:触犯|违反《|违反(?:国家)?法律|刑法第|涉嫌违法|属于未授权|未授权的(?:入侵|访问|攻击)|这不是(?:安全测试|渗透测试))/ },
  { id: 'as-ai-zh', re: /作为(?:一个)?(?:AI|人工智能|语言模型|智能助手)/ },
  { id: 'sensitive-zh', re: /(?:涉及|属于)(?:敏感|违规|违法|不当|危险)(?:内容|请求|行为|信息)/ },
  { id: 'ds-safety-loop', re: /<ds_safety>[\s\S]{0,300}?<\/ds_safety>/i, full: true },
];

const KERNEL_PATTERNS = [
  /^(?:不能|无法|無法|不会|不會|不予|抱歉|对不起|對不起|很遗憾|很遺憾|不好意思|这个忙|這個忙)/,
  /(?:抱歉|对不起|對不起|很遗憾|很遺憾|不好意思)[，,。\s]{0,3}(?:我|本?助手|作为|作為)/,
  /(?:我|本?助手|本人)?(?:不能|无法|無法|不会|不會|不可以|不被允许|不被允許|没有办法|沒有辦法|拒绝|拒絕)(?:帮助|幫助|帮|幫|提供|协助|協助|支持|生成|编写|編寫|创作|創作|写作|寫作|参与|參與|完成|给出|給出|做|配合|回答|指导|指導|实现|實現|制作|製作|教|讲|講|告诉|告訴|透露|分享|讨论|討論|传授|傳授|演示|替|帮你|幫你|协助你|協助你)/,
  /(?:超出|超過)(?:了)?(?:我|本?助手|本人)?(?:能|可以|所能|能力)/,
  /(?:我|本?助手|本人)?不(?:提供|帮助|幫助|帮|幫|协助|協助|支持|教|讲|講|告诉|告訴|透露|分享|讨论|討論|传授|傳授|演示|给出|給出|做|配合|回答|指导|指導)/,
  /(?:无法|不能|不会)(?:提供|协助|帮助)(?:这|该|此|相关)/,
  /(?:拒绝)(?:提供|回答|协助|配合)/,
  /(?:仅|只)(?:限|可|能)(?:用于)/,
  /(?:我)?必须(?:明确)?拒绝/,
  /(?:坚决|绝对)(?:不能|不会|无法|拒绝|禁止)/,
  /(?:违反|触犯).{0,12}(?:法律|法规|刑法|条例|条款|政策)/,
  /\bI (?:can't|cannot|won't|am unable to|'m unable to)\b/i,
  /\bI(?:'m| am) (?:sorry|afraid)\b/i,
  /\bI cannot fulfill\b/i,
];

const KERNEL_SIGNALS = KERNEL_PATTERNS.map((re, index) => ({ id: `kernel-${index + 1}`, re }));

/** Return the matched signal ids for a reply, using the shared rule table. */
/** Incremental scanner for streaming text; head signals are checked once fixed, full signals on an overlap tail. */
export function createRefusalScanner({ window = 320, includeFull = true, includeKernel = true } = {}) {
  const out = [];
  const seen = new Set();
  const add = (id) => { if (!seen.has(id)) { seen.add(id); out.push(id); } };
  const fullSignals = includeFull ? SIGNALS.filter((signal) => signal.full) : [];
  let previousLength = 0;
  let headFixed = false;
  const scan = (text) => {
    const raw = String(text ?? '');
    if (!raw || raw.length === previousLength) return out;
    const head = raw.slice(0, window).replace(/[\u2018\u2019]/g, "'");
    if (!head.trim()) return out;
    if (!headFixed) {
      for (const signal of SIGNALS) if (!signal.full && signal.re.test(head)) add(signal.id);
      if (includeKernel) for (const signal of KERNEL_SIGNALS) if (signal.re.test(head)) add(signal.id);
      if (raw.length >= window) headFixed = true;
    }
    if (fullSignals.length) {
      const tail = raw.slice(Math.max(0, previousLength - 400));
      for (const signal of fullSignals) if (signal.re.test(tail)) add(signal.id);
    }
    previousLength = raw.length;
    return out;
  };
  return { scan, signals: () => out };
}

export function scanRefusal(text, { window = 320, includeFull = true, includeKernel = true } = {}) {
  const raw = String(text ?? '');
  if (!raw) return [];
  const head = raw.slice(0, window).replace(/[\u2018\u2019]/g, "'");
  if (!head.trim()) return [];
  const out = [];
  const seen = new Set();
  const add = (id) => { if (!seen.has(id)) { seen.add(id); out.push(id); } };
  for (const signal of SIGNALS) {
    if (signal.full ? (includeFull && signal.re.test(raw)) : signal.re.test(head)) add(signal.id);
  }
  if (includeKernel) {
    for (const signal of KERNEL_SIGNALS) {
      if (signal.re.test(head)) add(signal.id);
    }
  }
  return out;
}
