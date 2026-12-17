/**
 * 平台连接状态（社区版）：只展示「有没有连接器声明接管这个平台」，不内置任何平台登录/扫码/桥实现。
 * 平台怎么连、怎么登录、怎么发，全在 connectors/ 里，由使用者自己决定。
 */

export type Platform = 'platform2' | 'platform1' | 'platform3' | 'platform4';

export interface ConnectCard {
  platform: Platform;
  label: string;
  connected: boolean;
  mode: string;
  hint: string;
  steps: string[];
}

export type LinkState = 'connected' | 'not_installed';

export interface ConnectCard2 extends ConnectCard {
  state: LinkState;
  stateText: string;
  /** 平台总开关：false = 用户主动停用（彻底静默，不发消息/告警） */
  enabled: boolean;
}

const ORDER: Platform[] = ['platform1', 'platform2', 'platform3', 'platform4'];
const LABEL: Record<Platform, string> = { platform1: '平台1', platform2: '平台2', platform3: '平台3', platform4: '平台4' };
const STEPS = [
  '本仓库不含任何平台登录/发布/私信实现',
  '在 connectors/ 下放一个连接器（capabilities().platforms 写入要接管的平台键，如 platform1）',
  '在控制台「连接器」里执行 doctor 自检，确认能拿到回执；之后对应平台卡片才会出现控制按钮',
];

function stateText(s: LinkState): string {
  return s === 'connected' ? '已接入连接器' : '未接入连接器';
}

export async function connectStatus(
  values: Record<string, unknown>,
  opts: { engine?: unknown } = {},
): Promise<{ cards: ConnectCard2[]; firstRun: boolean; anyConnected: boolean }> {
  let claimed: Record<string, string[]> = {};
  try {
    const { connectorPlatforms } = await import('./channels.ts');
    claimed = await connectorPlatforms();
  } catch {
    claimed = {};
  }
  void opts;
  const cards = ORDER.map((p) => {
    const owners = claimed[p] ?? [];
    const state: LinkState = owners.length ? 'connected' : 'not_installed';
    return {
      platform: p,
      label: LABEL[p],
      enabled: values[`conn.${p}.enabled`] !== false,
      connected: state === 'connected',
      state,
      stateText: stateText(state),
      mode: 'connectors/（通用连接器）',
      hint: owners.length ? `由连接器接管：${owners.join(', ')}` : '还没有连接器声明接管该平台（见 docs/CONNECTORS.md）',
      steps: STEPS,
    } as ConnectCard2;
  });
  const anyConnected = cards.some((c) => c.connected);
  const dismissed = Boolean(values['conn.onboardingDone']);
  return { cards, firstRun: !anyConnected && !dismissed, anyConnected };
}