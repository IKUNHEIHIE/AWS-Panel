import { useState, type ReactNode } from 'react';
import { Button, Empty, Select, Space, Typography } from 'antd';
import { ProCard } from '@ant-design/pro-components';
import { UserOutlined } from '@ant-design/icons';
import { readSession, writeSession } from '../../storage';
import type { AzureAccount, Subscription } from '../../azure';
import SubscriptionTag from './SubscriptionTag';

export type ScopeProps = {
  lang: 'zh' | 'en';
  accounts: AzureAccount[];
  account?: AzureAccount;
  onSelect: (id: string) => void;
  onManage: () => void;
};

export default function ScopePage({
  lang,
  accounts,
  account,
  onSelect,
  onManage,
  extra,
  children,
  billing,
}: ScopeProps & {
  extra?: ReactNode;
  children: (account: AzureAccount, sub: Subscription) => ReactNode;
  billing?: boolean;
}) {
  const zh = lang === 'zh';
  const [selection, setSelection] = useState(() =>
    readSession<Record<string, string>>('azure_subscriptions', {})
  );
  if (!account)
    return (
      <ProCard bordered>
        <Empty description={zh ? '尚未配置 Azure 账户' : 'No Azure accounts configured'}>
          <Button type="primary" onClick={onManage}>
            {zh ? '添加 Azure 账户' : 'Add Azure account'}
          </Button>
        </Empty>
      </ProCard>
    );
  const sub =
    account.subscriptions.find((s) => s.id === selection[account.id]) ??
    account.subscriptions.find((s) => s.id === account.default_subscription) ??
    account.subscriptions[0];
  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <ProCard bordered>
        <Space wrap size="middle">
          <Space>
            <UserOutlined style={{ color: '#52c41a' }} />
            <Typography.Text strong>{zh ? '当前账户' : 'Account'}</Typography.Text>
            <Select
              aria-label="Azure account"
              style={{ width: 'min(260px, 55vw)' }}
              value={account.id}
              onChange={onSelect}
              options={accounts.map((a) => ({ value: a.id, label: a.name }))}
            />
          </Space>
          <Space>
            {zh ? '订阅' : 'Subscription'}
            <Select
              aria-label="Subscription"
              style={{ width: 'min(210px, 55vw)' }}
              value={sub.id}
              options={account.subscriptions.map((s) => ({
                value: s.id,
                label: s.name + ' · ' + s.id.slice(-6),
              }))}
              onChange={(id) => {
                const next = { ...selection, [account.id]: id };
                setSelection(next);
                writeSession('azure_subscriptions', next);
              }}
            />
          </Space>
          <SubscriptionTag
            zh={zh}
            mode={billing ? 'cached' : 'selected'}
            scope={{ account_id: account.id, subscription: sub.id }}
          />
          <Button type="link" onClick={onManage}>
            {zh ? '管理账户' : 'Manage accounts'}
          </Button>
          {extra}
        </Space>
      </ProCard>
      {children(account, sub)}
    </Space>
  );
}
