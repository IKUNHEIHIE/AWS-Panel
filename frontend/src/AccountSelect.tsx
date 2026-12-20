import React, { useMemo } from 'react';
import { UserOutlined } from '@ant-design/icons';
import { Button, Divider, Select, Space, Tag, Tooltip, Typography } from 'antd';
import type { AccountSummary } from './types';

export interface AccountSelectProps {
  accounts: AccountSummary[];
  value?: string;
  onChange: (accountId: string, account: AccountSummary | null) => void;
  lang: 'zh' | 'en';
  size?: 'small' | 'middle' | 'large';
  style?: React.CSSProperties;
  onManageAccounts?: () => void;
}

export const AccountSelect: React.FC<AccountSelectProps> = ({
  accounts,
  value,
  onChange,
  lang,
  size = 'middle',
  style,
  onManageAccounts,
}) => {
  const selected = useMemo(
    () => accounts.find((a) => a.id === value) || null,
    [accounts, value]
  );

  const options = useMemo(
    () =>
      accounts.map((a) => ({
        value: a.id,
        label: a.name,
        searchText: `${a.name} ${a.note || ''} ${a.access_key_preview} ${a.account_id || ''} ${a.default_region}`.toLowerCase(),
        account: a,
      })),
    [accounts]
  );

  if (accounts.length === 0) {
    return (
      <Button danger size={size} onClick={onManageAccounts}>
        {lang === 'zh' ? '请先配置 AWS 账户' : 'Configure AWS Account'}
      </Button>
    );
  }

  return (
    <Tooltip
      title={
        selected
          ? `${selected.name} · ${selected.account_id ? `[${selected.account_id}]` : selected.access_key_preview}${selected.note ? ` · ${selected.note}` : ''}`
          : undefined
      }
    >
      <Select
        size={size}
        showSearch
        value={selected?.id}
        onChange={(id) => {
          const next = accounts.find((a) => a.id === id) || null;
          onChange(id, next);
        }}
        placeholder={lang === 'zh' ? '选择 AWS 账户' : 'Select AWS Account'}
        style={style}
        popupMatchSelectWidth={false}
        dropdownStyle={{ minWidth: 310, maxWidth: '92vw' }}
        options={options}
        filterOption={(input, option: any) =>
          String(option?.searchText || '').includes(input.trim().toLowerCase())
        }
        labelRender={(item) => {
          const acc = accounts.find((a) => a.id === item.value);
          if (!acc) return item.label;
          return (
            <Space size={6} style={{ maxWidth: '100%', overflow: 'hidden' }}>
              <UserOutlined style={{ color: '#52c41a', flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {acc.name}
              </span>
              {acc.profile?.account_type === 'free_plan' && (
                <Tag color="purple" style={{ margin: 0, fontSize: 11, lineHeight: '16px' }}>
                  Free
                </Tag>
              )}
              {acc.profile?.account_type === 'scp_restricted' && (
                <Tag color="orange" style={{ margin: 0, fontSize: 11, lineHeight: '16px' }}>
                  SCP
                </Tag>
              )}
              {acc.note && (
                <Typography.Text
                  type="secondary"
                  style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}
                >
                  ({acc.note})
                </Typography.Text>
              )}
            </Space>
          );
        }}
        optionRender={(option: any) => {
          const acc: AccountSummary | undefined = option.data?.account;
          if (!acc) return option.label;
          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: '2px 0' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <Typography.Text strong ellipsis style={{ maxWidth: 190 }}>
                  {acc.name}
                </Typography.Text>
                <Space size={4}>
                  {acc.profile?.account_type === 'free_plan' && (
                    <Tag color="purple" style={{ margin: 0 }}>
                      Free Plan
                    </Tag>
                  )}
                  {acc.profile?.account_type === 'scp_restricted' && (
                    <Tag color="orange" style={{ margin: 0 }}>
                      SCP
                    </Tag>
                  )}
                  <Tag style={{ margin: 0 }}>{acc.default_region}</Tag>
                  {acc.active && (
                    <Tag color="green" style={{ margin: 0 }}>
                      {lang === 'zh' ? '默认' : 'Default'}
                    </Tag>
                  )}
                  {acc.source === 'env' && (
                    <Tag color="blue" style={{ margin: 0 }}>
                      .env
                    </Tag>
                  )}
                  {acc.source === 'temp' && (
                    <Tag color="orange" style={{ margin: 0 }}>
                      {lang === 'zh' ? '临时' : 'Temp'}
                    </Tag>
                  )}
                </Space>
              </div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis>
                {acc.account_id ? `[${acc.account_id}] ` : `${acc.access_key_preview} `}
                {acc.note ? `· ${acc.note}` : ''}
              </Typography.Text>
            </div>
          );
        }}
        dropdownRender={(menu) => (
          <>
            {menu}
            {onManageAccounts && (
              <>
                <Divider style={{ margin: '6px 0' }} />
                <div style={{ padding: '0 4px 4px' }}>
                  <Button type="link" size="small" block onClick={onManageAccounts}>
                    {lang === 'zh' ? '管理 / 新增 / 编辑账户…' : 'Manage / Add / Edit Accounts…'}
                  </Button>
                </div>
              </>
            )}
          </>
        )}
      />
    </Tooltip>
  );
};
