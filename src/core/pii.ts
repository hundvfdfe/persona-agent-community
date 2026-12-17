/**
 * 可选 PII 模型层（默认关）
 *
 * 覆盖表裁决：三层 → 两层（正则层 + 可选 PII 模型层）；低置信直接放行，不做疑似记录。
 * 这里只提供挂钩与判定聚合，不内置任何模型：调用方通过 `registerPiiModel()` 注入一个
 * 打分函数即可（本地小模型、规则、或外部服务都行）。未注入时该层等价于关闭。
 */

export interface PiiModelVerdict {
  /** 是否检出（模型认为这段含 PII） */
  hit: boolean;
  /** 0..1 置信度 */
  confidence: number;
  /** 命中类别（A–H 之一，或自定义标签） */
  category?: string;
}

export type PiiModel = (text: string) => PiiModelVerdict | null;

let model: PiiModel | null = null;

export function registerPiiModel(fn: PiiModel | null): void {
  model = fn;
}

export function piiModelRegistered(): boolean {
  return !!model;
}

export type PiiDisposition = 'block' | 'redact' | 'pass';

/**
 * 聚合层：高置信阻断、中置信打码、低置信放行。
 * **fail-closed**：模型抛错或返回非法值 → 按“中置信打码”处理（宁可打码，不放原文过）。
 */
export function runPiiModel(text: string, enabled: boolean): { disposition: PiiDisposition; confidence: number; category?: string; error?: string } {
  if (!enabled || !model) return { disposition: 'pass', confidence: 0 };
  let v: PiiModelVerdict | null;
  try {
    v = model(text);
  } catch (e) {
    return { disposition: 'redact', confidence: 0.5, error: e instanceof Error ? e.message : String(e) };
  }
  if (!v || typeof v.confidence !== 'number' || !Number.isFinite(v.confidence)) {
    return { disposition: 'redact', confidence: 0.5, error: 'invalid_verdict' };
  }
  const c = Math.max(0, Math.min(1, v.confidence));
  if (v.hit && c >= 0.8) return { disposition: 'block', confidence: c, category: v.category };
  if (v.hit && c >= 0.5) return { disposition: 'redact', confidence: c, category: v.category };
  return { disposition: 'pass', confidence: c, category: v.category };
}

/** 打码：整段替换为占位符（保留长度语义，不保留原文） */
export function redactWhole(text: string, category = 'PII'): string {
  return `<PII:${category}:${Math.min(64, text.length)}>`;
}
