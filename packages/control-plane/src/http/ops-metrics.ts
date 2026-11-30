import { Hono } from "hono";
import { hashSecret, secretMatches } from "../ids.js";
import { bearerToken } from "./gateway.js";

export const METRICS_PATH = "/metrics";

export type RunStateCounts = { readonly running: number; readonly unsettled: number; readonly settled: number };

export type OpsSnapshot = {
  readonly computersOnline: number;
  readonly runs: RunStateCounts;
  readonly gatewayResponses: ReadonlyMap<number, number>;
  readonly gatewayFirstByte: HistogramSnapshot;
  readonly gatewayRequest: HistogramSnapshot;
  readonly continuationBacklog: number;
  readonly websockets: { readonly agent: number; readonly push: number; readonly live: number };
};

export type OpsMetricsDeps = {
  readonly token: string | null;
  read(): Promise<OpsSnapshot>;
};

/** 进程内的计数，重启归零，Prometheus 的 counter 本来就这么认。 */
export class StatusCounts {
  readonly #counts = new Map<number, number>();

  add(status: number): void {
    this.#counts.set(status, (this.#counts.get(status) ?? 0) + 1);
  }

  snapshot(): ReadonlyMap<number, number> {
    return new Map(this.#counts);
  }
}

/** 上界取网关几个时限附近：首字节 120 秒、读正文空闲 300 秒、总时长 600 秒，校准默认值时看落在哪一档。 */
export const DURATION_BUCKETS_SECONDS = [1, 5, 15, 30, 60, 120, 300, 600] as const;

export type HistogramSnapshot = {
  /** 与 DURATION_BUCKETS_SECONDS 一一对应的累计计数，不含 +Inf。 */
  readonly buckets: readonly number[];
  readonly count: number;
  readonly sum: number;
};

export class DurationHistogram {
  readonly #buckets: number[] = DURATION_BUCKETS_SECONDS.map(() => 0);
  #count = 0;
  #sum = 0;

  observe(seconds: number): void {
    DURATION_BUCKETS_SECONDS.forEach((upper, index) => {
      if (seconds <= upper) this.#buckets[index] = (this.#buckets[index] ?? 0) + 1;
    });
    this.#count += 1;
    this.#sum += seconds;
  }

  snapshot(): HistogramSnapshot {
    return { buckets: [...this.#buckets], count: this.#count, sum: this.#sum };
  }
}

export type GatewayTimings = {
  /** 发出请求到上游回响应头。首字节到点没回的按到点那一刻记。 */
  readonly firstByte: DurationHistogram;
  /** 发出请求到网关这边收尾：正文转完、到点、出错或电脑先断开。 */
  readonly request: DurationHistogram;
};

function histogramLines(name: string, help: string, snapshot: HistogramSnapshot): string[] {
  return [
    `# HELP ${name} ${help}`,
    `# TYPE ${name} histogram`,
    ...DURATION_BUCKETS_SECONDS.map((upper, index) => `${name}_bucket{le="${upper}"} ${snapshot.buckets[index] ?? 0}`),
    `${name}_bucket{le="+Inf"} ${snapshot.count}`,
    `${name}_sum ${snapshot.sum}`,
    `${name}_count ${snapshot.count}`,
  ];
}

export function createOpsMetrics(deps: OpsMetricsDeps): Hono {
  const app = new Hono();
  app.get(METRICS_PATH, async (c) => {
    if (deps.token === null) return c.json({ error: "没有这个对象" }, 404);
    const presented = bearerToken(c.req.header("authorization"));
    if (presented === null || !secretMatches(presented, hashSecret(deps.token)))
      return c.json({ error: "指标 token 不对" }, 401);
    return c.body(prometheusText(await deps.read()), 200, {
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
    });
  });
  return app;
}

function prometheusText(snapshot: OpsSnapshot): string {
  const gateway = [...snapshot.gatewayResponses].toSorted(([left], [right]) => left - right);
  return [
    "# HELP baize_computers_online 这个控制面上能派活的电脑台数。",
    "# TYPE baize_computers_online gauge",
    `baize_computers_online ${snapshot.computersOnline}`,
    "# HELP baize_runs 库里的 run 按状态分：running 还没结束，unsettled 结束了账还没结，settled 账已结清。",
    "# TYPE baize_runs gauge",
    `baize_runs{state="running"} ${snapshot.runs.running}`,
    `baize_runs{state="unsettled"} ${snapshot.runs.unsettled}`,
    `baize_runs{state="settled"} ${snapshot.runs.settled}`,
    "# HELP baize_gateway_responses_total 网关 /chat/completions 回给电脑的状态码，含上游原样转回的和网关自己回的 401、429、502、504。",
    "# TYPE baize_gateway_responses_total counter",
    ...gateway.map(([code, count]) => `baize_gateway_responses_total{code="${code}"} ${count}`),
    ...histogramLines(
      "baize_gateway_first_byte_seconds",
      "网关转出的补全请求从发出到上游回响应头的秒数，首字节到点没回的按到点记。",
      snapshot.gatewayFirstByte,
    ),
    ...histogramLines(
      "baize_gateway_request_seconds",
      "网关转出的补全请求从发出到收尾的秒数，含正文转完、到点、出错和电脑先断开。",
      snapshot.gatewayRequest,
    ),
    "# HELP baize_continuation_backlog 换电脑后还欠着没起的接续，补扫每 30 秒捡一遍。",
    "# TYPE baize_continuation_backlog gauge",
    `baize_continuation_backlog ${snapshot.continuationBacklog}`,
    "# HELP baize_websocket_connections 当前开着的 WebSocket：agent 是电脑代理，push 是网页推送，live 是画面观看者。",
    "# TYPE baize_websocket_connections gauge",
    `baize_websocket_connections{kind="agent"} ${snapshot.websockets.agent}`,
    `baize_websocket_connections{kind="push"} ${snapshot.websockets.push}`,
    `baize_websocket_connections{kind="live"} ${snapshot.websockets.live}`,
    "",
  ].join("\n");
}
