import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useSettingsQuery } from '../api/hooks';
import { PathField, PathListField } from '../components/PathPicker';
import { Icon } from '../components/Sprite';
import { PageHeader } from '../components/PageHeader';
import { useToast } from '../components/Toast';
import { useI18n } from '../i18n';
import type { PublicSettings } from '../api/types';


interface FormState {
  provider: 'auto' | 'fake' | 'openai';
  model: string;
  baseUrl: string;
  apiKey: string;
  comfyUrl: string;
  workflow: string;
  workflowsDir: string;
  godotBin: string;
  unityBin: string;
  skillsDirs: string[];
  mcpConfigs: string[];
  projectsRoot: string;
  artLibrary: string;
  sidebarWidth: string;
}

function toForm(settings: PublicSettings): FormState {
  return {
    provider: settings.model.provider,
    model: settings.model.model,
    baseUrl: settings.model.baseUrl,
    apiKey: '',
    comfyUrl: settings.image.url,
    workflow: settings.image.workflow,
    workflowsDir: settings.image.workflowsDir,
    godotBin: settings.engines.godotBin,
    unityBin: settings.engines.unityBin,
    skillsDirs: settings.agent.skillsDirs,
    mcpConfigs: settings.agent.mcpConfigs,
    projectsRoot: settings.projects.root,
    artLibrary: settings.art?.library ?? '',
    sidebarWidth: String(settings.layout?.sidebarWidth ?? 420),
  };
}

export function SettingsPage() {
  const { t } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const settingsQuery = useSettingsQuery();
  const [form, setForm] = useState<FormState>();
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (settingsQuery.data && !form) setForm(toForm(settingsQuery.data.settings));
  }, [settingsQuery.data, form]);

  function patch<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((current) => (current ? { ...current, [key]: value } : current));
  }

  async function save() {
    if (!form) return;
    setStatus(t('common.loading'));
    try {
      await api.saveSettings({
        model: {
          provider: form.provider,
          model: form.model,
          baseUrl: form.baseUrl,
          ...(form.apiKey ? { apiKey: form.apiKey } : {}),
        },
        image: { url: form.comfyUrl, workflow: form.workflow, workflowsDir: form.workflowsDir },
        engines: { godotBin: form.godotBin, unityBin: form.unityBin },
        agent: { skillsDirs: form.skillsDirs, mcpConfigs: form.mcpConfigs },
        projects: { root: form.projectsRoot },
        art: { library: form.artLibrary },
        layout: { sidebarWidth: Number(form.sidebarWidth) || 420 },
      });
      await queryClient.invalidateQueries({ queryKey: ['studio'] });
      setStatus(t('settings.saved'));
      toast.push(t('settings.saved'));
    } catch (error) {
      setStatus((error as Error).message);
      toast.push((error as Error).message, 'error');
    }
  }

  if (!form) {
    return (
      <>
        <PageHeader title={t('studio.settings')} />
        <main className="settings-main">
          <p className="context-path">{t('common.loading')}…</p>
        </main>
      </>
    );
  }

  return (
    <>
      <PageHeader title={t('studio.settings')} meta={t('settings.crumbSub')} />
      <main className="settings-main">
        <div className="settings-grid">
          <section className="settings-card">
            <h1>{t('settings.title')}</h1>
            <p>
              {t('settings.introLead')} <code>.gamedream/studio/settings.json</code>
              {t('settings.introTail')}
            </p>

            <h2>{t('settings.sectionModel')}</h2>
            <label className="settings-field">
              <span>Provider</span>
              <select value={form.provider} onChange={(event) => patch('provider', event.target.value as FormState['provider'])}>
                <option value="auto">auto</option>
                <option value="fake">fake</option>
                <option value="openai">openai</option>
              </select>
            </label>
            <label className="settings-field">
              <span>Model</span>
              <input value={form.model} placeholder="gpt-4o-mini" onChange={(event) => patch('model', event.target.value)} />
            </label>
            <label className="settings-field">
              <span>Base URL</span>
              <input value={form.baseUrl} placeholder="https://api.openai.com/v1" onChange={(event) => patch('baseUrl', event.target.value)} />
            </label>
            <label className="settings-field">
              <span>{t('settings.apiKey')}</span>
              <input
                type="password"
                autoComplete="new-password"
                value={form.apiKey}
                placeholder={settingsQuery.data?.settings.model.hasApiKey ? t('settings.apiKeySaved') : 'sk-...'}
                onChange={(event) => patch('apiKey', event.target.value)}
              />
            </label>

            <h2>{t('settings.sectionMedia')}</h2>
            <label className="settings-field">
              <span>ComfyUI URL</span>
              <input value={form.comfyUrl} placeholder="http://127.0.0.1:8188" onChange={(event) => patch('comfyUrl', event.target.value)} />
            </label>
            <PathField
              label={t('settings.legacyWorkflow')}
              kind="file"
              filter="JSON (*.json)|*.json|All files (*.*)|*.*"
              value={form.workflow}
              placeholder="D:/path/workflow.json"
              onChange={(value) => patch('workflow', value)}
            />
            <PathField
              label={t('settings.workflowsDir')}
              kind="folder"
              value={form.workflowsDir}
              placeholder={t('settings.workflowsDirPlaceholder')}
              onChange={(value) => patch('workflowsDir', value)}
            />

            <h2>{t('settings.sectionAgent')}</h2>
            <PathListField
              label={t('settings.skillsRoot')}
              kind="folder"
              addLabel={t('settings.addFolder')}
              values={form.skillsDirs}
              onChange={(values) => patch('skillsDirs', values)}
            />
            <PathListField
              label={t('settings.mcpConfig')}
              kind="file"
              filter="JSON (*.json)|*.json|All files (*.*)|*.*"
              addLabel={t('settings.addFile')}
              values={form.mcpConfigs}
              onChange={(values) => patch('mcpConfigs', values)}
            />
            <p className="context-path" title={settingsQuery.data?.settingsFile}>
              {t('settings.agentSettingsFile')}: {settingsQuery.data?.settingsFile ?? '—'}
            </p>
            <p className="context-note">{t('settings.agentSettingsFileHint')}</p>

            <h2>{t('settings.sectionProjects')}</h2>
            <PathField
              label={t('settings.projectsRoot')}
              kind="folder"
              value={form.projectsRoot}
              placeholder={t('settings.projectsRootPlaceholder')}
              onChange={(value) => patch('projectsRoot', value)}
            />
            <p className="context-note">{t('settings.projectsRootHint')}</p>

            <h2>{t('settings.sectionArt')}</h2>
            <PathField
              label={t('settings.artLibrary')}
              kind="folder"
              value={form.artLibrary}
              placeholder="F:/美术资产/整理输出/02_独立图块"
              onChange={(value) => patch('artLibrary', value)}
            />
            <p className="context-note">{t('settings.artLibraryHint')}</p>

            <label className="settings-field">
              <span>{t('settings.sidebarWidth')}</span>
              <input
                type="number"
                min={320}
                max={720}
                step={20}
                value={form.sidebarWidth}
                onChange={(event) => patch('sidebarWidth', event.target.value)}
              />
            </label>
            <p className="context-note">{t('settings.sidebarWidthHint')}</p>

            <h2>{t('settings.sectionEngine')}</h2>
            <PathField
              label={t('settings.godotBin')}
              kind="file"
              filter="Executable (*.exe)|*.exe|All files (*.*)|*.*"
              value={form.godotBin}
              placeholder="D:/godot/Godot.exe"
              onChange={(value) => patch('godotBin', value)}
            />
            <PathField
              label={t('settings.unityBin')}
              kind="folder"
              value={form.unityBin}
              placeholder="D:/unity/6000.6.9f1/Editor"
              onChange={(value) => patch('unityBin', value)}
            />

            <div className="settings-actions">
              <button className="button primary" type="button" onClick={() => void save()}>
                <Icon name="check" /> {t('settings.save')}
              </button>
              <span className="status">{status}</span>
            </div>
          </section>

        </div>
      </main>
    </>
  );
}
