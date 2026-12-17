/**
 * 连接器的「收消息」中枢：把声明了 receive 的连接器和内核管线接上。
 *
 * 流程：连接器 inbound(emit) → emit({uid,text,chat_id,...}) → engine.enqueueInbound → 生成回复
 *      → 连接器 send({...text: 回复}) → 平台
 *
 * 内核不关心平台是什么：平台名由连接器自己传（'platform1' / 'xxx' 都行），
 * 没有任何平台专属逻辑；连接器不给 send 就只收不回，这里会如实记录。
 */
import { listConnectors } from './registry.ts';

/**
 * @param engine 内核实例（需要 enqueueInbound）
 * @param audit  可选审计函数 (detail) => Promise<void>
 */
export async function startConnectorBridges(engine, audit) {
  const log = typeof audit === 'function' ? audit : async () => {};
  const stops = [];
  const started = [];
  const problems = [];

  let list = [];
  try {
    list = await listConnectors(true);
  } catch (err) {
    return { started, problems: [{ connector: '-', error: String(err?.message ?? err) }], stop: async () => {} };
  }

  for (const c of list) {
    let cap = null;
    try {
      cap = await Promise.resolve(c.capabilities());
    } catch {
      cap = null;
    }
    if (!cap || cap.receive !== true || typeof c.inbound !== 'function') continue;
    const hasSend = typeof c.send === 'function';
    try {
      const stop = await c.inbound(async (msg) => {
        const text = String(msg?.text ?? '').trim();
        if (!text) return null;
        const platform = String(msg?.platform ?? c.id);
        const uid = String(msg?.uid ?? '');
        const chatId = String(msg?.chat_id ?? uid ?? '');
        const scopeType = String(msg?.scope_type ?? 'private');
        try {
          const turn = await engine.enqueueInbound({
            text,
            scope_type: scopeType,
            scope_id: chatId,
            requester: uid,
            requester_name: msg?.name ? String(msg.name) : undefined,
            isOwner: msg?.isOwner === true,
            platform,
            subject_id: uid,
            session_id: `${scopeType}:${chatId}`,
          });
          const reply = String(turn?.reply ?? '');
          if (hasSend && reply) {
            await c.send({
              platform,
              chat_id: chatId,
              target_uid: uid,
              kind: 'text',
              text: reply,
              reply_to: msg?.msg_id ? String(msg.msg_id) : undefined,
            });
          }
          return turn;
        } catch (err) {
          await log({ type: 'connector', scope: 'inbound', detail: { connector: c.id, platform, error: String(err?.message ?? err) } });
          return null;
        }
      });
      if (typeof stop === 'function') stops.push(stop);
      started.push({ connector: c.id, canSend: hasSend, platforms: Array.isArray(cap.platforms) ? cap.platforms : [] });
    } catch (err) {
      problems.push({ connector: c.id, error: String(err?.message ?? err) });
    }
  }

  return {
    started,
    problems,
    stop: async () => {
      for (const s of stops) {
        try {
          await s();
        } catch {
          /* 停不掉也不该拖垮退出 */
        }
      }
    },
  };
}
