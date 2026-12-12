import { useState, type FormEvent } from "react";
import { Download } from "lucide-react";
import {
  KEPT_EDGE_BYTES,
  MAX_ROUTINE_RUNS,
  RETAIN_TEXT_LIMIT_BYTES,
  SESSION_SWEEP_INTERVAL_MS,
  SESSION_TTL_MS,
  type User,
} from "@baize/shared";
import { exportDataUrl } from "../api/client.js";
import { useApp } from "../state/app.js";

type Deletion =
  | { status: "closed" }
  | { status: "confirming"; email: string; error: string | null }
  | { status: "deleting"; email: string };

const KB = 1024;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const sweepHours = SESSION_SWEEP_INTERVAL_MS / HOUR_MS;

const STORAGE_COLUMNS = [
  ["where", "存放位置"],
  ["retention", "保留期限"],
  ["cleanup", "如何清理"],
] as const;

const STORAGE: ReadonlyArray<{ name: string; where: string; retention: string; cleanup: string }> = [
  {
    name: "对话和工作记录",
    where: `控制面数据库。工作记录上传前，截图换成一行占位，超过 ${RETAIN_TEXT_LIMIT_BYTES / KB} KB 的输出只留头尾各 ${KEPT_EDGE_BYTES / KB} KB。`,
    retention: "不自动清理。",
    cleanup: "删 Bot 时清除它自己那个群的对话和它的工作记录。群解散后，对话仍会保留。",
  },
  {
    name: "会话文件",
    where: "干活那台电脑上，每个 Bot 按群保存原样的会话，截图原图和完整输出都在。",
    retention: "不自动清理。",
    cleanup: "删 Bot 时，如果电脑在线，会删除该 Bot 的整个文件夹。",
  },
  {
    name: "记忆和偏好",
    where: "控制面数据库，每个 Bot 一份，随配置发到电脑上。",
    retention: "不自动清理。",
    cleanup: "可在 Bot 页逐条删除，删 Bot 时一起删。",
  },
  {
    name: "技能",
    where: "正本存于控制面数据库，Bot 所在电脑上保存副本。",
    retention: "不自动清理。",
    cleanup: "删除技能或 Bot 时，如果电脑在线，会一并删除副本。",
  },
  {
    name: "浏览器登录态",
    where: "电脑的数据目录。这台电脑上的 Bot 共用。",
    retention: "不自动清理。",
    cleanup: "删除 Bot 或账号后，电脑上的浏览器登录态仍会保留。",
  },
  {
    name: "图片、草稿和品牌手册",
    where: "控制面数据库。起草用到的配图和品牌手册也会写到 Bot 文件夹。",
    retention: "不自动清理。",
    cleanup: "删除账号时清除数据库里的资料。电脑上的副本会保留。",
  },
  {
    name: "用量和例行记录",
    where: "控制面数据库，每次派活记一笔。",
    retention: `用量保留至账号删除。每个例行大约只留最近 ${MAX_ROUTINE_RUNS} 次运行记录，正在跑的那次和每个定时触发器最近到点的那次也留着，所以有时会多出几条。`,
    cleanup: "删除账号时清除用量。删除 Bot 或群后仍保留用量。例行记录按保留期限自动清理。",
  },
  {
    name: "网页登录",
    where: "控制面数据库。",
    retention: `${SESSION_TTL_MS / DAY_MS} 天过期。`,
    cleanup: `过期的登录记录${sweepHours === 1 ? "每小时" : `每 ${sweepHours} 小时`}清一次。`,
  },
];

// D14：导出 JSON 和删账号。对话保留期、收回分享链接不做。
export const PrivacyPage = ({ user }: { user: User }) => {
  const { actions } = useApp();
  const [deletion, setDeletion] = useState<Deletion>({ status: "closed" });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (deletion.status !== "confirming") return;
    const { email } = deletion;
    setDeletion({ status: "deleting", email });
    actions
      .deleteAccount(email.trim())
      .catch((cause: unknown) =>
        setDeletion({ status: "confirming", email, error: cause instanceof Error ? cause.message : "没删成，请重试" }),
      );
  };

  return (
    <div className="privacy-page" data-testid="privacy-page">
      <div className="row-card">
        <span>
          <b>导出全部数据</b>
          <small>
            项目、草稿、例行、每个 Bot 的资料、技能和记住的偏好、品牌手册，打成一个 JSON。不含任何登录凭据。
          </small>
        </span>
        <a className="ghost-button" href={exportDataUrl} download data-testid="privacy-export">
          <Download size={14} aria-hidden="true" />
          导出
        </a>
      </div>

      {deletion.status === "closed" ? (
        <div className="row-card">
          <div className="privacy-delete-info">
            <b>删除账号</b>
            <small data-testid="privacy-delete-note">
              删除 Bot、项目、对话、例行和授权，断开已连接的电脑。删除后无法恢复。电脑上的数据目录和 App
              存的连接凭据不会跟着删。
            </small>
            <details className="privacy-details">
              <summary>如何清理 Mac 上的数据和凭据</summary>
              <p>
                先退出白泽 App，再删除整个 <code>~/Library/Application Support/白泽</code> 目录。这个目录也存放 App
                设置和连接凭据。
              </p>
            </details>
          </div>
          <button
            type="button"
            className="ghost-button"
            data-testid="privacy-delete"
            onClick={() => setDeletion({ status: "confirming", email: "", error: null })}
          >
            删除账号
          </button>
        </div>
      ) : (
        <form className="row-card privacy-delete-form" data-testid="privacy-delete-form" onSubmit={submit}>
          <label className="field">
            <span>输入你的邮箱 {user.email} 确认删除</span>
            <input
              type="email"
              autoComplete="off"
              data-testid="privacy-delete-email"
              value={deletion.email}
              disabled={deletion.status === "deleting"}
              onChange={(event) => setDeletion({ status: "confirming", email: event.target.value, error: null })}
            />
            {deletion.status === "confirming" && deletion.error !== null ? (
              <small className="error" role="alert" data-testid="privacy-delete-error">
                {deletion.error}
              </small>
            ) : null}
          </label>
          <span className="budget-actions">
            <button
              type="button"
              className="ghost-button"
              disabled={deletion.status === "deleting"}
              onClick={() => setDeletion({ status: "closed" })}
            >
              取消
            </button>
            <button
              type="submit"
              className="primary-button is-danger"
              data-testid="privacy-delete-confirm"
              disabled={deletion.status === "deleting" || deletion.email.trim() !== user.email}
            >
              永久删除
            </button>
          </span>
        </form>
      )}

      <section className="privacy-storage" data-testid="privacy-storage">
        <h3 className="group-label" id="privacy-storage-title">
          资料存放与保留
        </h3>
        <table className="privacy-storage-table" role="table" aria-labelledby="privacy-storage-title">
          <thead role="rowgroup">
            <tr role="row">
              <th scope="col" role="columnheader">
                资料类别
              </th>
              {STORAGE_COLUMNS.map(([field, label]) => (
                <th key={field} scope="col" role="columnheader">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody role="rowgroup">
            {STORAGE.map((item) => (
              <tr key={item.name} role="row" data-testid="privacy-storage-item">
                <th scope="row" role="rowheader">
                  {item.name}
                </th>
                {STORAGE_COLUMNS.map(([field, label]) => (
                  <td key={field} role="cell">
                    <span className="privacy-storage-label" aria-hidden="true">
                      {label}
                    </span>
                    {item[field]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <details className="privacy-details">
          <summary>技术细节与目录路径</summary>
          <ul>
            <li>
              Mac 上的白泽 App 数据目录：<code>~/Library/Application Support/白泽/bots</code>
            </li>
            <li>
              远程电脑的数据目录：<code>/home/node/.baize/bots</code>
            </li>
            <li>
              Bot 文件夹内的 <code>sessions</code> 按群存会话，<code>skills</code> 存技能副本，<code>drafts</code>{" "}
              存配图，<code>brand.md</code> 存品牌手册。
            </li>
            <li>
              电脑的数据目录内，<code>chrome-profile</code> 存浏览器登录态。
            </li>
          </ul>
        </details>
      </section>
    </div>
  );
};
