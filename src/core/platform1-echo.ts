/** 社区版：回声检测没有平台上下文，只保留最近文本集合。 */
const seen = new Set();
export function recordPlatform1OutboundEcho(text) {
  const t = String(text ?? '').trim();
  if (!t) return;
  seen.add(t);
  if (seen.size > 100) {
    const first = seen.values().next().value;
    if (first) seen.delete(first);
  }
}
export function isPlatform1OutboundEcho(text) {
  return seen.has(String(text ?? '').trim());
}
