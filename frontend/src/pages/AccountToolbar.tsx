import { useState, type ReactNode } from 'react';
import { Button, Input, Popconfirm, Typography } from 'antd';
import { ReloadOutlined, SearchOutlined } from '@ant-design/icons';

export function AccountToolbar({
  zh, provider, total, count, query, setQuery, onRefresh, children,
}: {
  zh: boolean;
  provider: 'AWS' | 'Azure';
  total: number;
  count: number;
  query: string;
  setQuery: (value: string) => void;
  onRefresh: () => Promise<void>;
  children: ReactNode;
}) {
  const [loading, setLoading] = useState(false);
  const refresh = zh ? '刷新账户列表' : 'Refresh account list';
  const hint = provider === 'AWS'
    ? (zh ? '搜索账户、ID、区域或备注' : 'Name, ID, region or note')
    : (zh ? '搜索账户、应用 ID 或订阅' : 'Name, client ID or subscription');
  return (
    <div className="manage-controls">
      <div className="manage-bar">
        <Typography.Text strong style={{ fontSize: 16 }}>
          {provider} {zh ? '账户' : 'accounts'} ({count === total ? total : count + ' / ' + total})
        </Typography.Text>
        <Input
          aria-label={hint}
          className="manage-search"
          prefix={<SearchOutlined />}
          allowClear
          placeholder={hint}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="manage-group">
          <Button
            icon={<ReloadOutlined />}
            title={refresh}
            aria-label={refresh}
            loading={loading}
            onClick={async () => {
              setLoading(true);
              try { await onRefresh(); } finally { setLoading(false); }
            }}
          />
          {children}
        </div>
      </div>
    </div>
  );
}

export function RemoveAccount({
  zh, name, identity, onConfirm, children,
}: {
  zh: boolean;
  name: string;
  identity: string;
  onConfirm: () => Promise<void>;
  children: ReactNode;
}) {
  return (
    <Popconfirm
      overlayClassName="account-remove"
      title={zh ? '从面板移除此账户？' : 'Remove account from panel?'}
      description={
        <>
          <div><strong>{name}</strong></div>
          <div>{identity}</div>
          {zh ? '仅移除面板配置，保留云端资源。' : 'Cloud resources will be retained.'}
        </>
      }
      okText={zh ? '移除' : 'Remove'}
      okButtonProps={{ danger: true }}
      onConfirm={onConfirm}
    >
      {children}
    </Popconfirm>
  );
}
