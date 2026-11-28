import type { ReactNode } from 'react';
import { NavLink } from 'react-router-dom';

/**
 * 页面头：所有页面用同一行结构（标题 / 说明 / 动作），
 * 这样切换页面时除了内容，什么都不跳。
 */
export function PageHeader({
  title,
  meta,
  actions,
  tabs,
}: {
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  tabs?: ReactNode;
}) {
  return (
    <div className="page-head">
      <div className="page-head-main">
        <h1 className="page-title">{title}</h1>
        {meta ? <p className="page-meta">{meta}</p> : null}
      </div>
      {tabs ? <div className="page-tabs">{tabs}</div> : null}
      {actions ? <div className="page-head-actions">{actions}</div> : null}
    </div>
  );
}

export interface PageTab {
  to: string;
  label: string;
  end?: boolean;
}

/** 分区内的二级切换（场景 ↔ 洞察、素材 ↔ 图库）。 */
export function PageTabs({ items }: { items: PageTab[] }) {
  return (
    <>
      {items.map((item) => (
        <NavLink key={item.to} to={item.to} end={item.end}>
          {item.label}
        </NavLink>
      ))}
    </>
  );
}
