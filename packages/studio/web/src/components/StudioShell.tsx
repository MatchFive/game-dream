import type { ReactNode } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { Icon } from './Sprite';
import { useI18n } from '../i18n';

/**
 * 应用外壳：品牌、一级导航、当前页名、全局动作。
 *
 * 之前每个页面自己渲染 <Topbar> 并各自传 crumb / actions，长度差三倍，
 * 导航被挤得左右横跳。现在导航只在这里出现一次，**位置由布局固定**：
 * 品牌 | 导航 | 页名（可截断）| 动作，只有页名那一格会变长变短。
 */

const SECTIONS: Array<{ to: string; key: string; end?: boolean }> = [
  { to: '/', key: 'studio.workbench', end: true },
  { to: '/scenes', key: 'studio.scenes' },
  { to: '/assets', key: 'studio.assets' },
  { to: '/projects', key: 'studio.projects' },
];

/** 路由 → 页名。子页面（洞察 / 图库）仍然属于各自的一级分区。 */
const TITLES: Array<[RegExp, string]> = [
  [/^\/scenes\/insights/, 'insights.title'],
  [/^\/scenes/, 'studio.scenes'],
  [/^\/library/, 'library.title'],
  [/^\/assets/, 'studio.assets'],
  [/^\/projects/, 'studio.projects'],
  [/^\/settings/, 'studio.settings'],
  [/^\/$/, 'studio.workbench'],
];

export function StudioShell({ children }: { children: ReactNode }) {
  const { t, locale, toggle } = useI18n();
  const { pathname } = useLocation();
  const titleKey = TITLES.find(([pattern]) => pattern.test(pathname))?.[1] ?? 'studio.workbench';

  return (
    <>
      <header className="topbar studio-topbar shell-bar">
        <a className="brand" href="/" style={{ textDecoration: 'none' }}>
          <span className="brand-mark">
            <Icon name="spark" />
          </span>
          <span className="brand-name">GAMEDREAM</span>
          <span className="brand-sub">STUDIO</span>
        </a>

        <nav className="studio-nav" aria-label="Studio sections">
          {SECTIONS.map((section) => (
            <NavLink key={section.to} to={section.to} end={section.end}>
              {t(section.key)}
            </NavLink>
          ))}
        </nav>

        <div className="shell-title" title={t(titleKey)}>
          {t(titleKey)}
        </div>

        <div className="shell-actions">
          <button
            className="icon-btn"
            type="button"
            onClick={toggle}
            aria-label={locale === 'zh' ? 'Switch to English' : '切换到中文'}
          >
            {locale === 'zh' ? 'EN' : '中'}
          </button>
          <NavLink
            className="studio-nav-gear"
            to="/settings"
            title={t('studio.settings')}
            aria-label={t('studio.settings')}
          >
            <Icon name="gear" />
          </NavLink>
        </div>
      </header>
      {children}
    </>
  );
}
