import { useState, type FormEvent } from "react";
import type { Bot, BotId, CreateToolRequest, ToolConnection, ToolConnectionId, UpdateToolRequest } from "@baize/shared";

type Props = {
  tools: ToolConnection[];
  bots: Record<BotId, Bot>;
  onCreate: (draft: CreateToolRequest) => Promise<void>;
  onUpdate: (id: ToolConnectionId, patch: UpdateToolRequest) => Promise<void>;
  onDelete: (id: ToolConnectionId) => Promise<void>;
};

const usersOf = (tool: ToolConnection, bots: Bot[]): string => {
  const assigned = bots.filter((bot) => tool.assignedBotIds.includes(bot.id));
  if (assigned.length === 0) return "没人在用";
  if (assigned.length === bots.length) return `全部 ${bots.length} 个 Bot 在用`;
  return `${assigned.map((bot) => bot.name).join("、")} 在用`;
};

const ToolCard = ({
  tool,
  bots,
  expanded,
  onToggle,
  onUpdate,
  onDelete,
}: {
  tool: ToolConnection;
  bots: Bot[];
  expanded: boolean;
  onToggle: () => void;
  onUpdate: Props["onUpdate"];
  onDelete: Props["onDelete"];
}) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [token, setToken] = useState("");
  const pending = tool.status === "awaiting_authorization";

  const update = async (patch: UpdateToolRequest): Promise<boolean> => {
    setBusy(true);
    setError("");
    try {
      await onUpdate(tool.id, patch);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败，请重试");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const authorize = async () => {
    if (await update({ authorization: token.trim() })) setToken("");
  };

  const disconnect = async () => {
    if (!window.confirm("断开后所有 Bot 都用不了它")) return;
    setBusy(true);
    setError("");
    try {
      await onDelete(tool.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "断开失败，请重试");
      setBusy(false);
    }
  };

  return (
    <div className="tool-connection" data-testid="tool-card" data-tool-name={tool.name}>
      <div className="row-card tool-connection-head">
        <span>
          <b>{tool.name}</b>
          {pending ? (
            <em className="tool-status" data-testid="tool-status">
              待授权
            </em>
          ) : null}
          <small>{new URL(tool.url).host} · MCP</small>
          <small data-testid="tool-local-only-status">{tool.localOnly ? "只在本机用" : "本机与远程电脑可用"}</small>
        </span>
        <div className="tool-connection-actions">
          <span data-testid="tool-assignment">{usersOf(tool, bots)}</span>
          <button
            type="button"
            className="ghost-button"
            data-testid="tool-edit-assignment"
            aria-expanded={expanded}
            onClick={onToggle}
          >
            改分配
          </button>
        </div>
      </div>
      {pending ? (
        <div className="tool-pending" data-testid="tool-pending">
          <p>待授权，还用不了。点开填授权，或无凭据再试。</p>
          <div className="tool-pending-actions">
            <button
              type="button"
              className="ghost-button"
              data-testid="tool-authorize-open"
              aria-expanded={expanded}
              disabled={busy}
              onClick={onToggle}
            >
              填授权
            </button>
            <button
              type="button"
              className="ghost-button"
              data-testid="tool-retry-anonymous"
              disabled={busy}
              onClick={() => void update({ authorization: null })}
            >
              无凭据再试
            </button>
          </div>
        </div>
      ) : null}
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
      {expanded ? (
        <div className="tool-connection-detail" data-testid="tool-details">
          <div className="row-card">
            <span>
              <b>只在本机用</b>
              <small>凭据只发给这台 Mac，远程电脑上的 Bot 用不了这个插件</small>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={tool.localOnly}
              aria-label="只在本机用"
              className={`switch${tool.localOnly ? " is-on" : ""}`}
              data-testid="tool-local-only-switch"
              disabled={busy}
              onClick={() => void update({ localOnly: !tool.localOnly })}
            />
          </div>
          {pending ? (
            <>
              <p className="tool-section-label">授权</p>
              <div className="tool-authorize">
                <input
                  data-testid="tool-authorization-patch"
                  value={token}
                  placeholder="Bearer …"
                  disabled={busy}
                  onChange={(event) => setToken(event.target.value)}
                />
                <button
                  type="button"
                  className="primary-button"
                  data-testid="tool-authorize-save"
                  disabled={busy || token.trim() === ""}
                  onClick={() => void authorize()}
                >
                  保存授权
                </button>
              </div>
            </>
          ) : null}
          <p className="tool-section-label">哪些 Bot 能用</p>
          <div className="tool-bot-list">
            {bots.map((bot) => (
              <label key={bot.id} className="tool-bot-option">
                <input
                  type="checkbox"
                  data-testid="tool-bot-checkbox"
                  data-bot-name={bot.name}
                  checked={tool.assignedBotIds.includes(bot.id)}
                  disabled={busy}
                  onChange={(event) => {
                    const assignedBotIds = event.target.checked
                      ? [...tool.assignedBotIds, bot.id]
                      : tool.assignedBotIds.filter((id) => id !== bot.id);
                    void update({ assignedBotIds });
                  }}
                />
                {bot.name}
              </label>
            ))}
          </div>
          <p className="tool-section-label">操作</p>
          <div className="tool-operation-list">
            {tool.operations.map((operation) => {
              const purpose = operation.description.trim() || operation.name;
              return (
                <div className="tool-operation" role="group" aria-label={purpose} key={operation.name}>
                  <b>{purpose}</b>
                  <div className="tool-operation-approval">
                    <span>{operation.needsApproval ? "执行前确认" : "直接执行"}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={operation.needsApproval}
                      aria-label={`${purpose}：执行前确认`}
                      className={`switch${operation.needsApproval ? " is-on" : ""}`}
                      data-testid="tool-operation-switch"
                      data-operation-name={operation.name}
                      disabled={busy}
                      onClick={() =>
                        void update({
                          operations: tool.operations.map((item) => ({
                            name: item.name,
                            needsApproval: item.name === operation.name ? !item.needsApproval : item.needsApproval,
                          })),
                        })
                      }
                    />
                  </div>
                  {purpose === operation.name ? null : <small>{operation.name}</small>}
                </div>
              );
            })}
          </div>
          <button
            type="button"
            className="ghost-button tool-disconnect"
            data-testid="tool-disconnect"
            disabled={busy}
            onClick={() => void disconnect()}
          >
            断开
          </button>
        </div>
      ) : null}
    </div>
  );
};

export const ToolsPage = ({ tools, bots, onCreate, onUpdate, onDelete }: Props) => {
  const [expandedName, setExpandedName] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [authorization, setAuthorization] = useState("");
  const [localOnly, setLocalOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const botList = Object.values(bots);

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const draft: CreateToolRequest = {
      name: name.trim(),
      url: url.trim(),
      localOnly,
      ...(authorization.trim() === "" ? {} : { authorization: authorization.trim() }),
    };
    setBusy(true);
    setError("");
    try {
      await onCreate(draft);
      setExpandedName(draft.name);
      setName("");
      setUrl("");
      setAuthorization("");
      setLocalOnly(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "连接失败，请重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="tools-page" data-testid="tools-page">
      <p className="tools-intro">插件归你，不归某个 Bot。连一次，勾给哪些 Bot 用。</p>
      <div className="tools-list" data-testid="tools-list">
        {tools.map((tool) => (
          <ToolCard
            key={tool.id}
            tool={tool}
            bots={botList}
            expanded={expandedName === tool.name}
            onToggle={() => setExpandedName(expandedName === tool.name ? null : tool.name)}
            onUpdate={onUpdate}
            onDelete={onDelete}
          />
        ))}
      </div>

      <section className="tools-create">
        <h3>接一个新插件（MCP）</h3>
        <form className="tools-create-form" data-testid="tool-create-form" onSubmit={(event) => void create(event)}>
          <label className="field">
            <span>名字</span>
            <input
              data-testid="tool-name-input"
              required
              maxLength={40}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="field">
            <span>MCP 地址</span>
            <input
              data-testid="tool-url-input"
              required
              type="url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
            />
          </label>
          <label className="field">
            <span>授权头（可选）</span>
            <input
              data-testid="tool-authorization-input"
              value={authorization}
              placeholder="Bearer …，没有就留空"
              onChange={(event) => setAuthorization(event.target.value)}
            />
          </label>
          <div className="row-card">
            <span>
              <b>只在本机用</b>
              <small>凭据只发给这台 Mac，远程电脑上的 Bot 用不了这个插件</small>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={localOnly}
              aria-label="只在本机用"
              className={`switch${localOnly ? " is-on" : ""}`}
              data-testid="tool-create-local-only-switch"
              disabled={busy}
              onClick={() => setLocalOnly(!localOnly)}
            />
          </div>
          <button type="submit" className="primary-button" data-testid="tool-connect" disabled={busy}>
            连接
          </button>
          {error ? (
            <p className="error" role="alert" data-testid="tool-create-error">
              {error}
            </p>
          ) : null}
        </form>
      </section>

      <p className="tools-foot">
        Bot 设置里的「可用工具」点进来也是这一页。平台账号和登录在「账号与电脑」里，过期了 Bot
        不会猜密码，会停下请你接管登录。
      </p>
    </div>
  );
};
