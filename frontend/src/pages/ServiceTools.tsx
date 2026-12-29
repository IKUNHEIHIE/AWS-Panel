import { useState, type ReactNode } from 'react';
import { Alert, Button, Empty, Input, Typography } from 'antd';
import { SearchOutlined, UserOutlined } from '@ant-design/icons';
import { ProCard } from '@ant-design/pro-components';
import { AccountSelect } from '../AccountSelect';
import type { AccountSummary } from '../types';
import { QueryError } from './instances/useInventory';
import './instances/instances.css';
import './network.css';
import './services.css';

export function ServiceAccount({ accounts, activeAccount, onSelectAccount, onManageAccounts, lang, children }: {
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  onSelectAccount: (id: string) => void;
  onManageAccounts: () => void;
  lang: 'zh' | 'en';
  children?: ReactNode;
}) {
  const zh = lang === 'zh';
  return (
    <ProCard bordered size="small">
      <div className="instance-scope">
        <div className="instance-field">
          <Typography.Text strong>
            <UserOutlined style={{ color: '#52c41a' }} /> {zh ? '当前账户' : 'Account'}
          </Typography.Text>
          <AccountSelect accounts={accounts} value={activeAccount?.id} onChange={onSelectAccount}
            lang={lang} onManageAccounts={onManageAccounts} style={{ width: 260 }} />
        </div>
        {activeAccount && <div className="instance-scope-meta">
          {children}
          <Typography.Text type="secondary">
            {activeAccount.account_id ? 'ID ' + activeAccount.account_id : activeAccount.access_key_preview}
            {activeAccount.note && ' · ' + activeAccount.note}
          </Typography.Text>
          <Button type="link" onClick={onManageAccounts}>{zh ? '管理账户' : 'Manage accounts'}</Button>
        </div>}
      </div>
    </ProCard>
  );
}

type State = { loading: boolean; error?: string; stale?: boolean; updatedAt?: number };

export function ListNotice({ state, zh }: { state: State; zh: boolean }) {
  if (state.error) return <QueryError zh={zh} error={state.error} hasData={!!state.updatedAt} />;
  if (!state.loading && state.stale && state.updatedAt) return (
    <Alert showIcon type="warning" message={zh
      ? '资源可能已变化，当前显示上次查询结果。请重新查询后操作。'
      : 'Showing previous results. Refresh before making changes.'} />
  );
  return null;
}

export function useListSearch<T>(rows: T[], fields: (row: T) => unknown[], label: string, onChange?: () => void) {
  const [value, setValue] = useState('');
  const term = value.trim().toLowerCase();
  const change = (next: string) => {
    setValue(next);
    onChange?.();
  };
  return {
    visible: term ? rows.filter(row => fields(row).flat().some(field =>
      field != null && String(field).toLowerCase().includes(term))) : rows,
    reset: term ? () => change('') : undefined,
    clear: () => change(''),
    control: <Input allowClear prefix={<SearchOutlined />} placeholder={label} aria-label={label}
      value={value} onChange={e => change(e.target.value)} />,
  };
}

export function listEmpty(zh: boolean, state?: State, reset?: () => void) {
  if (state?.loading) return zh ? '正在查询…' : 'Loading…';
  if (state && (state.error || (state.stale && state.updatedAt))) return zh ? '请重新查询' : 'Please retry';
  if (state && !state.updatedAt) return zh ? '点击查询加载列表' : 'Run a query to load this list';
  if (!reset) return zh ? '暂无记录' : 'No records';
  return (
    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh ? '没有匹配的记录' : 'No matching records'}>
      <Button onClick={reset}>{zh ? '清除筛选' : 'Clear filters'}</Button>
    </Empty>
  );
}
