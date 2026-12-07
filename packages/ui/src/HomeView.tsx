import { type ReactNode, useId, useRef, useState } from "react";
import type { PageEntry } from "../../host-bridge/src";
import { Icon } from "./Icon";
import { detectPlatform, isMobilePlatform, shortcutLabel } from "./platform";

export const untitledPageLabel = "未命名页面";
export const isUntitled = (page: Pick<PageEntry, "title">) =>
  !page.title.trim() || undefined;
export const pageTitle = (page: Pick<PageEntry, "title">) =>
  isUntitled(page) ? untitledPageLabel : page.title;

function dateLabel(time: number, now: Date, withRelativeMinutes: boolean) {
  const date = new Date(time);
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const minutes = Math.floor((now.getTime() - time) / 60_000);
  if (withRelativeMinutes && minutes >= 0 && minutes < 60) {
    return minutes === 0 ? "刚刚" : `${minutes} 分钟前`;
  }
  if (date.toDateString() === now.toDateString()) return `今天 ${clock}`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return `昨天 ${clock}`;
  const year =
    date.getFullYear() === now.getFullYear() ? "" : `${date.getFullYear()}年`;
  return `${year}${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
}

export function activityDate(time: number, now = new Date()) {
  return dateLabel(time, now, false);
}

export function Tabs({
  labels,
  label,
  prefix,
  tab,
  select,
}: {
  labels: readonly string[];
  label: string;
  prefix: string;
  tab: number;
  select: (index: number) => void;
}) {
  const items = useRef<Array<HTMLButtonElement | null>>([]);
  return (
    <div className="lyo-tabs" role="tablist" aria-label={label}>
      {labels.map((name, index) => (
        <button
          key={name}
          type="button"
          role="tab"
          ref={(element) => {
            items.current[index] = element;
          }}
          id={`${prefix}-tab-${index}`}
          aria-controls={`${prefix}-panel-${index}`}
          aria-selected={tab === index}
          tabIndex={tab === index ? 0 : -1}
          onClick={() => select(index)}
          onKeyDown={(event) => {
            const last = labels.length - 1;
            let next: number;
            switch (event.key) {
              case "ArrowRight":
                next = index === last ? 0 : index + 1;
                break;
              case "ArrowLeft":
                next = index === 0 ? last : index - 1;
                break;
              case "Home":
                next = 0;
                break;
              case "End":
                next = last;
                break;
              default:
                return;
            }
            event.preventDefault();
            select(next);
            items.current[next]?.focus();
          }}
        >
          {name}
        </button>
      ))}
    </div>
  );
}

const tabs = ["最近访问", "置顶"];

function pageLocation(page: PageEntry, byId: ReadonlyMap<string, PageEntry>) {
  const parents: PageEntry[] = [];
  const seen = new Set([page.doc_id]);
  let parent = page.parent_id ? byId.get(page.parent_id) : undefined;
  while (parent && !seen.has(parent.doc_id)) {
    seen.add(parent.doc_id);
    parents.unshift(parent);
    parent = parent.parent_id ? byId.get(parent.parent_id) : undefined;
  }
  return parents;
}

export function HomeView({
  recent,
  pinned,
  byId,
  open,
  create,
  onImport,
  pageActions,
}: {
  recent: PageEntry[];
  pinned: PageEntry[];
  byId: ReadonlyMap<string, PageEntry>;
  open: (id: string) => void;
  create: () => void;
  onImport: () => void;
  pageActions: (page: PageEntry) => ReactNode;
}) {
  const [tab, setTab] = useState(0);
  const platform = detectPlatform(
    typeof navigator === "undefined" ? undefined : navigator,
  );
  const prefix = useId();
  const now = new Date();
  const rows = tab === 0 ? recent : pinned;

  return (
    <section className="lyo-home" aria-label="主页">
      <h1>主页</h1>
      <div className="lyo-home-shortcuts">
        <button className="lyo-home-card" type="button" onClick={create}>
          <span className="lyo-home-card__icon">
            <Icon name="page-plus" />
          </span>
          <span>
            新建页面{" "}
            {!isMobilePlatform(platform) && (
              <kbd>{shortcutLabel(platform, "N", true)}</kbd>
            )}
          </span>
        </button>
        <button
          className="lyo-home-card"
          type="button"
          onClick={(event) => {
            event.currentTarget.focus();
            onImport();
          }}
        >
          <span className="lyo-home-card__icon">
            <Icon name="import" />
          </span>
          <span>导入 Markdown</span>
        </button>
      </div>
      <Tabs
        labels={tabs}
        label="主页页面列表"
        prefix={prefix}
        tab={tab}
        select={setTab}
      />
      {tabs.map((name, index) => (
        <div
          key={name}
          role="tabpanel"
          id={`${prefix}-panel-${index}`}
          aria-labelledby={`${prefix}-tab-${index}`}
          hidden={tab !== index}
        >
          {tab === index &&
            (rows.length ? (
              <table className="lyo-home-list" aria-label={name}>
                <colgroup>
                  <col />
                  <col className="lyo-home-location" />
                  <col className="lyo-home-time" />
                  <col className="lyo-home-actions" />
                </colgroup>
                <thead>
                  <tr className="lyo-home-list__head">
                    <th scope="col">标题</th>
                    <th scope="col" className="lyo-home-location">
                      位置
                    </th>
                    <th scope="col">最近访问</th>
                    <th scope="col" aria-label="页面操作">
                      <Icon name="more" />
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.slice(0, 50).map((page) => {
                    const location = pageLocation(page, byId);
                    return (
                      <tr className="lyo-home-row" key={page.doc_id}>
                        <td className="lyo-home-row__title">
                          <button
                            type="button"
                            onClick={() => open(page.doc_id)}
                          >
                            <span className="lyo-page-icon" aria-hidden="true">
                              {page.icon || <Icon name="doc" />}
                            </span>
                            <span data-untitled={isUntitled(page)}>
                              {pageTitle(page)}
                            </span>
                          </button>
                        </td>
                        <td
                          className="lyo-home-location"
                          title={
                            location.map(pageTitle).join(" › ") || "我的页面"
                          }
                        >
                          {location.length
                            ? location.map((parent, index) => (
                                <span key={parent.doc_id}>
                                  {index ? " › " : ""}
                                  <span data-untitled={isUntitled(parent)}>
                                    {pageTitle(parent)}
                                  </span>
                                </span>
                              ))
                            : "我的页面"}
                        </td>
                        <td>
                          {page.opened_at == null
                            ? "—"
                            : dateLabel(page.opened_at, now, true)}
                        </td>
                        <td>{pageActions(page)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <div className="lyo-overlay-empty">
                <Icon name={tab === 0 ? "clock" : "star"} size={32} />
                <p>
                  {tab === 1
                    ? "暂无置顶页面"
                    : byId.size
                      ? "暂无最近访问"
                      : "开始写作"}
                </p>
                <button
                  className="lyo-btn"
                  data-variant="primary"
                  type="button"
                  onClick={create}
                >
                  新建页面
                </button>
              </div>
            ))}
        </div>
      ))}
    </section>
  );
}
