/**
 * 平台总开关（防打扰）的唯一判定口：settings 里的 conn.<platform>.enabled（缺省 true）。
 *
 * 语义（一处定义，所有发送入口共用，别各自再写一份判断）：
 *  - 停用 = 该平台彻底静默：不发出任何消息（文本/图片/分享/表情/动态/评论/语音）、
 *    不发该平台的掉线/异常告警、不主动找人、群聊私聊都不自动回；
 *  - 入站仍然照常收（只读不写回）：记忆该记还记，避免停用期间丢上下文；
 *  - 启用 = 立即恢复。
 *
 * 判定只看 values，不读盘、不依赖 Engine 实例，纯函数便于单测。
 */

export type KnownPlatform = 'platform3' | 'platform1' | 'platform2' | 'platform4';

/** 控制台「连接」页有三张卡；platform4 只作为兼容保留（没接通） */
export const KNOWN_PLATFORMS: KnownPlatform[] = ['platform3', 'platform1', 'platform2', 'platform4'];

/** 「已停用」文案（大屏 / 卡片 / 拒绝原因共用一份，避免各处写法不一致） */
export const OFF_LABEL = '已停用';

function normPlatform(platform: unknown): string {
  return String(platform ?? '')
    .toLowerCase()
    .trim();
}

/** 该平台是否启用（缺省 true：没配过 = 启用，保持老行为） */
export function platformOn(values: Record<string, unknown> | null | undefined, platform: unknown): boolean {
  const p = normPlatform(platform);
  if (!p) return true;
  const v = values ?? {};
  return v[`conn.${p}.enabled`] !== false;
}

/** 拒绝原因（透传给调用方 / 审计；明确是「被用户停用」而不是「发送失败」） */
export function offReason(platform: unknown): string {
  return `platform_disabled:${normPlatform(platform)}`;
}

/**
 * 发送闸：返回 null = 放行，返回字符串 = 拒绝原因。
 * 每个「真的会往外发」的入口第一行都该是它。
 */
export function denyOutbound(values: Record<string, unknown> | null | undefined, platform: unknown): string | null {
  return platformOn(values, platform) ? null : offReason(platform);
}

/** 三个平台的启用状态（大屏/接口共用） */
export function platformEnabledMap(values: Record<string, unknown> | null | undefined): Array<{ id: string; enabled: boolean; label: string }> {
  const labelOf = (p: string): string => (p === 'platform3' ? '平台3' : p === 'platform1' ? '平台1' : p === 'platform2' ? '平台2' : p === 'platform4' ? '平台4' : p);
  return KNOWN_PLATFORMS.map((p) => ({ id: p, enabled: platformOn(values, p), label: labelOf(p) }));
}
