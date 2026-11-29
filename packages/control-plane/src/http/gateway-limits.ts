import type { ComputerId } from "@baize/shared";

export type GatewayLimits = {
  readonly firstByteTimeoutMs: number;
  readonly totalTimeoutMs: number;
  /** 流式响应里上游沉默这么久，网关就往下补一行 SSE 注释。 */
  readonly heartbeatIntervalMs: number;
  readonly requestsPerMinute: number;
  readonly burst: number;
};

// 首字节 120 秒：比 Pi 自己的 300 秒读头超时短，挂住的上游先由网关回 504，Pi 才能拿到状态码去重试和报错。
// 总时长 600 秒：运行器一次最多要 8192 个输出 token，慢上游每秒十几个 token 也够说完。
// 心跳 15 秒：电脑那头 Node 的 undici 两次收到数据之间超过 300 秒就断流，Pi 只报一句 terminated。
// 流里上游沉默时有心跳顶着，到总时长由网关补那条超时事件，结局只有网关这一个说法。
// 每台电脑每分钟 600 次、突发 120：一台电脑最多十来个 Bot 并发，每次模型请求通常要好几秒，正常用够不着，只挡失控的循环。
export const DEFAULT_GATEWAY_LIMITS: GatewayLimits = {
  firstByteTimeoutMs: 120_000,
  totalTimeoutMs: 600_000,
  heartbeatIntervalMs: 15_000,
  requestsPerMinute: 600,
  burst: 120,
};

/**
 * Pi 交给运行器的只有错误的 message，SSE error 事件里的 type、code 和 504 的状态码之外的字段都到不了控制面，
 * 所以错误码以 `[baize:<码>]` 打头写进 message，`events.ts` 认这个标签，不认中文措辞。
 * 码名和流尾那句都不能带 timeout、terminated、5xx 这类词：Pi 按 message 正则判断要不要整轮重试，
 * 流尾超时一旦被重试，每次都要再等满总时长。`packages/e2e/test/gateway-timeout.test.ts` 钉着流尾只请求一次。
 */
export type GatewayErrorCode = "gateway_deadline" | "upstream_deadline";

export const gatewayErrorTag = (code: GatewayErrorCode): string => `[baize:${code}]`;

export function gatewayErrorCode(detail: string): GatewayErrorCode | null {
  const code = /\[baize:([a-z_]+)\]/.exec(detail)?.[1];
  return code === "gateway_deadline" || code === "upstream_deadline" ? code : null;
}

type Bucket = { tokens: number; refilledAt: number };

export class RequestBuckets {
  readonly #buckets = new Map<ComputerId, Bucket>();
  readonly #perMs: number;

  constructor(
    private readonly limits: Pick<GatewayLimits, "requestsPerMinute" | "burst">,
    private readonly now: () => number = Date.now,
  ) {
    this.#perMs = limits.requestsPerMinute / 60_000;
  }

  take(computerId: ComputerId): number | null {
    const now = this.now();
    const bucket = this.#buckets.get(computerId) ?? { tokens: this.limits.burst, refilledAt: now };
    bucket.tokens = Math.min(this.limits.burst, bucket.tokens + (now - bucket.refilledAt) * this.#perMs);
    bucket.refilledAt = now;
    this.#buckets.set(computerId, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return null;
    }
    return (1 - bucket.tokens) / this.#perMs;
  }
}
