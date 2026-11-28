import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useProjectsQuery, useSettingsQuery } from '../api/hooks';
import { PathField } from '../components/PathPicker';
import { PageHeader } from '../components/PageHeader';
import { useToast } from '../components/Toast';
import { useI18n } from '../i18n';

type EngineChoice = 'godot' | 'unity' | 'web';

/**
 * 项目页：从哪来、到哪去。
 *
 * 新建/导入是**日常动作**，不是配置——放在设置里等于让每次开工先翻一遍参数表。
 * 这里只放和"选哪个工程"有关的东西，模型/引擎/技能仍然是 /settings 的事。
 */
export function ProjectsPage() {
  const { t } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const settingsQuery = useSettingsQuery();
  const projectsQuery = useProjectsQuery();

  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [engine, setEngine] = useState<EngineChoice>('godot');
  const [dir, setDir] = useState('');
  const [importPath, setImportPath] = useState('');
  const [importEngine, setImportEngine] = useState<EngineChoice | 'auto'>('auto');
  const [busy, setBusy] = useState(false);

  const projects = projectsQuery.data?.projects ?? [];
  const current = projectsQuery.data?.current;
  const projectsRoot = projectsQuery.data?.projectsRoot ?? settingsQuery.data?.workspace ?? '';
  const workspace = settingsQuery.data?.workspace ?? '';

  async function createProject() {
    if (!name.trim() && !dir.trim()) {
      toast.push(t('settings.needName'), 'error');
      return;
    }
    setBusy(true);
    try {
      const result = await api.createProject({
        name,
        prompt,
        engine,
        dir,
      });
      setName('');
      setPrompt('');
      setDir('');
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
      toast.push(result.note ?? t('settings.projectCreated'));
    } catch (error) {
      toast.push((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function openProject(path: string, targetEngine?: EngineChoice | 'auto') {
    if (!path.trim()) return;
    setBusy(true);
    try {
      const result = await api.openProject(
        path,
        targetEngine && targetEngine !== 'auto' ? targetEngine : undefined,
      );
      setImportPath('');
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
      toast.push(t('settings.projectOpened'));
      // 打开就是切换：直接进那个项目的 Studio（同进程的 ephemeral 端口），
      // 不要让人自己复制地址。
      if (result?.url) window.location.assign(result.url);
    } catch (error) {
      const message = (error as Error).message;
      toast.push(
        /needsEngine|引擎/.test(message) ? `${message} —— ${t('settings.pickEngineHint')}` : message,
        'error',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        title={t('settings.projectsTitle')}
        meta={projectsRoot && workspace && projectsRoot !== workspace
          ? `${t('settings.projectsRoot')}：${projectsRoot} · ${t('settings.workspace')}：${workspace}`
          : workspace || '—'}
      />

      <main className="settings-main">
        <div className="settings-grid">
          <section className="settings-card">
            <h1>{t('settings.projectsCurrent')}</h1>
            {current ? (
              <div className="project-row">
                <div className="name">
                  <strong>
                    {projects.find((project) => project.path === current)?.name
                      ?? current.split(/[\\/]/).pop()
                      ?? current}
                  </strong>
                  <small>{current}</small>
                </div>
              </div>
            ) : (
              <p className="context-path">{t('settings.projectsNoneOpen')}</p>
            )}

            <h2>{t('settings.projectsList')}</h2>
            <div className="project-list">
              {projects.map((project) => (
                <div className="project-row" key={project.path}>
                  <div className="name">
                    <strong>{project.name}</strong>
                    <small>{project.path}</small>
                  </div>
                  <div className="actions">
                    <span className="current">{project.engine}</span>
                    {project.path === current ? (
                      <span className="current">{t('settings.current')}</span>
                    ) : (
                      <button
                        className="button secondary"
                        type="button"
                        disabled={busy}
                        onClick={() => void openProject(project.path)}
                      >
                        {t('common.open')}
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {projects.length === 0 && <p className="context-path">{t('settings.noProjects')}</p>}
            </div>
          </section>

          <section className="settings-card">
            <h1>{t('settings.newProject')}</h1>
            <label className="settings-field">
              <span>{t('settings.dirName')}</span>
              <input value={name} placeholder="my-survivor" onChange={(event) => setName(event.target.value)} />
            </label>
            <label className="settings-field">
              <span>{t('settings.engine')}</span>
              <select value={engine} onChange={(event) => setEngine(event.target.value as EngineChoice)}>
                <option value="godot">Godot</option>
                <option value="unity">Unity</option>
                <option value="web">Web</option>
              </select>
            </label>
            <PathField
              label={t('settings.createDir')}
              kind="folder"
              value={dir}
              placeholder={projectsRoot
                ? `${t('settings.createDirPlaceholder')} · ${projectsRoot}`
                : t('settings.createDirPlaceholder')}
              onChange={setDir}
            />
            <label className="settings-field">
              <span>{t('settings.prompt')}</span>
              <textarea
                value={prompt}
                placeholder={t('settings.promptPlaceholder')}
                onChange={(event) => setPrompt(event.target.value)}
              />
            </label>
            <p className="context-note">{t('settings.createNote')}</p>
            <div className="settings-actions">
              <button className="button primary" type="button" disabled={busy} onClick={() => void createProject()}>
                {busy ? t('settings.creating') : t('settings.create')}
              </button>
            </div>

            <h2>{t('settings.openExisting')}</h2>
            <PathField
              label={t('settings.projectPath')}
              kind="folder"
              value={importPath}
              placeholder="D:/projects/my-game"
              onChange={setImportPath}
            />
            <label className="settings-field">
              <span>{t('settings.engine')}</span>
              <select
                value={importEngine}
                onChange={(event) => setImportEngine(event.target.value as EngineChoice | 'auto')}
              >
                <option value="auto">{t('settings.engineAuto')}</option>
                <option value="godot">Godot</option>
                <option value="unity">Unity</option>
                <option value="web">Web</option>
              </select>
            </label>
            <p className="context-note">{t('settings.openEngineHint')}</p>
            <div className="settings-actions">
              <button
                className="button secondary"
                type="button"
                disabled={busy}
                onClick={() => void openProject(importPath, importEngine)}
              >
                {t('settings.open')}
              </button>
            </div>
          </section>
        </div>
      </main>
    </>
  );
}
