// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RequestSummary } from '../api/types';

vi.mock('../api/client', () => ({
  api: {
    approve: vi.fn(),
    savePolicyTool: vi.fn(),
    startAgent: vi.fn(),
    clearBatches: vi.fn(),
    cancelBatch: vi.fn(),
    applyCandidate: vi.fn(),
    rollbackBatch: vi.fn(),
    candidateDiff: vi.fn(),
    policy: vi.fn(),
  },
}));

const { RequestRail } = await import('./RequestRail');
const { I18nProvider } = await import('../i18n');

function request(id: string, title: string, status: RequestSummary['status']): RequestSummary {
  return {
    schema: 1,
    id,
    title,
    prompt: `${title} 的需求`,
    createdAt: '2026-11-29T00:00:00.000Z',
    updatedAt: '2026-11-29T00:00:00.000Z',
    status,
    scenes: [],
    batches: [],
    exports: [],
    acceptance: [],
    constraints: [],
    stats: { scenes: 2, passed: 1, batches: 1, exports: 0 },
  };
}

beforeEach(() => {
  // 展开"高级"时 AgentPanel 会挂 fetch 订阅，这里只需要它不炸
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('request rail', () => {
  it('lists every request and marks the active one', () => {
    const requests = [request('a', '丹田格', 'done'), request('b', '五行灵脉', 'running')];
    render(
      <I18nProvider>
        <RequestRail requests={requests} activeId="b" onSelect={() => undefined} onCreate={async () => undefined} />
      </I18nProvider>,
    );
    expect(screen.getByText('丹田格')).toBeTruthy();
    const active = screen.getByText('五行灵脉').closest('button');
    expect(active?.getAttribute('aria-current')).toBe('true');
    // 没有计划时不显示 x/y 进度，显示通过/场景数
    // 两条都没计划时显示各自 通过/场景；用例里两条都是 1/2
    expect(screen.getAllByText('1/2')).toHaveLength(2);
  });

  it('shows plan progress for the active request, without repeating the steps', () => {
    const requests = [request('a', '丹田格', 'done'), request('b', '五行灵脉', 'running')];
    render(
      <I18nProvider>
        <RequestRail
          requests={requests}
          activeId="b"
          plan={[
            { title: '形状表', status: 'done' },
            { title: '相生链', status: 'active' },
            { title: '相克', status: 'pending' },
          ]}
          onSelect={() => undefined}
          onCreate={async () => undefined}
        />
      </I18nProvider>,
    );
    // 进度数留在列表里（一眼看做到第几步），但**不展开步骤**：
    // 右栏已经有一份完整的计划，同一份东西出现两次会让人怀疑哪份是新的
    expect(screen.getByText('1/3')).toBeTruthy();
    expect(screen.queryByText('相生链')).toBeNull();
  });

  it('selects a request and creates one from the composer', async () => {
    const onSelect = vi.fn();
    const onCreate = vi.fn(async () => undefined);
    render(
      <I18nProvider>
        <RequestRail requests={[request('a', '丹田格', 'done')]} onSelect={onSelect} onCreate={onCreate} />
      </I18nProvider>,
    );
    await userEvent.click(screen.getByText('丹田格'));
    expect(onSelect).toHaveBeenCalledWith('a');

    await userEvent.click(screen.getByRole('button', { name: '新需求' }));
    const input = screen.getByRole('textbox');
    await userEvent.type(input, '做一个带城墙的港口镇');
    await userEvent.click(screen.getByRole('button', { name: /创建/ }));
    expect(onCreate).toHaveBeenCalledWith('做一个带城墙的港口镇');
  });
});
