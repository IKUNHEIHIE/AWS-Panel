import React, { useState } from 'react';
import {
  CheckCircleOutlined,
  DeleteOutlined,
  KeyOutlined,
  PlusOutlined,
  SafetyCertificateOutlined,
  SwapOutlined,
} from '@ant-design/icons';
import {
  ModalForm,
  ProCard,
  ProForm,
  ProFormSelect,
  ProFormSwitch,
  ProFormText,
  ProTable,
} from '@ant-design/pro-components';
import type { ProColumns } from '@ant-design/pro-components';
import { Alert, App, Badge, Button, Popconfirm, Space, Tag, Typography } from 'antd';
import { api } from '../api';
import { useRegionSelectProps } from '../regionFavorites';
import type { AccountSummary, RegionInfo } from '../types';

interface Props {
  lang: 'zh' | 'en';
  accounts: AccountSummary[];
  regions: RegionInfo[];
  defaultRegion: string;
  onRefresh: () => Promise<void>;
}

export const AccountsPage: React.FC<Props> = ({
  lang,
  accounts,
  regions,
  defaultRegion,
  onRefresh,
}) => {
  const { message } = App.useApp();
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [tempLoading, setTempLoading] = useState(false);

  const regionSelectProps = useRegionSelectProps(regions, lang);

  const handleActivate = async (id: string) => {
    try {
      await api.activateAccount(id);
      message.success(lang === 'zh' ? '已切换当前账户' : 'Account activated');
      await onRefresh();
    } catch (e: any) {
      message.error(e.message);
    }
  };

  const handleVerify = async (id: string) => {
    setVerifyingId(id);
    try {
      const res = await api.verifyAccount(id);
      message.success(
        lang === 'zh'
          ? `验证通过：Account ${res.account_id} (${res.arn})`
          : `Verified: Account ${res.account_id} (${res.arn})`
      );
      await onRefresh();
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setVerifyingId(null);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api.deleteAccount(id);
      message.success(lang === 'zh' ? '账户已删除' : 'Account deleted');
      await onRefresh();
    } catch (e: any) {
      message.error(e.message);
    }
  };

  const columns: ProColumns<AccountSummary>[] = [
    {
      title: lang === 'zh' ? '状态' : 'Status',
      dataIndex: 'active',
      width: 90,
      render: (_, row) =>
        row.active ? (
          <Badge status="processing" text={lang === 'zh' ? '当前' : 'Active'} />
        ) : (
          <Badge status="default" text={lang === 'zh' ? '备用' : 'Idle'} />
        ),
    },
    {
      title: lang === 'zh' ? '账户名称' : 'Account Name',
      dataIndex: 'name',
      render: (_, row) => (
        <Space>
          <Typography.Text strong>{row.name}</Typography.Text>
          {row.source === 'env' && <Tag color="blue">.env</Tag>}
          {row.source === 'temp' && <Tag color="orange">{lang === 'zh' ? '临时' : 'Temp'}</Tag>}
          {row.source === 'saved' && <Tag color="green">{lang === 'zh' ? '本地加密' : 'Encrypted'}</Tag>}
        </Space>
      ),
    },
    {
      title: 'Access Key',
      dataIndex: 'access_key_preview',
      render: (_, row) => <Typography.Text code>{row.access_key_preview}</Typography.Text>,
    },
    {
      title: lang === 'zh' ? '默认区域' : 'Default Region',
      dataIndex: 'default_region',
      render: (_, row) => <Tag>{row.default_region}</Tag>,
    },
    {
      title: lang === 'zh' ? 'AWS 身份 (STS)' : 'AWS Identity',
      dataIndex: 'arn',
      ellipsis: true,
      render: (_, row) =>
        row.arn ? (
          <Typography.Text type="secondary" copyable={{ text: row.arn }}>
            {row.account_id ? `[${row.account_id}] ` : ''}
            {row.arn}
          </Typography.Text>
        ) : (
          <Typography.Text type="secondary">-</Typography.Text>
        ),
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      valueType: 'option',
      width: 260,
      render: (_, row) => [
        !row.active && (
          <Button
            key="use"
            type="primary"
            size="small"
            icon={<SwapOutlined />}
            onClick={() => handleActivate(row.id)}
          >
            {lang === 'zh' ? '切换使用' : 'Activate'}
          </Button>
        ),
        <Button
          key="verify"
          size="small"
          icon={<SafetyCertificateOutlined />}
          loading={verifyingId === row.id}
          onClick={() => handleVerify(row.id)}
        >
          {lang === 'zh' ? '验证' : 'Verify'}
        </Button>,
        row.source !== 'env' && (
          <Popconfirm
            key="del"
            title={lang === 'zh' ? '确认删除该账户？' : 'Delete this account?'}
            onConfirm={() => handleDelete(row.id)}
          >
            <Button size="small" danger icon={<DeleteOutlined />} />
          </Popconfirm>
        ),
      ],
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        message={
          lang === 'zh'
            ? '自托管安全模式：已自动加载本地 .env 凭证；新增的保存账户使用本地 AES-256-GCM 加密存储于 data/store.enc.json，Secret Key 永不回传前端。'
            : 'Self-hosted Secure Mode: Local .env credentials auto-loaded. Saved accounts are encrypted locally with AES-256-GCM and secrets are never sent back to the browser.'
        }
      />

      <ProCard
        title={lang === 'zh' ? '已保存账户' : 'Saved Accounts'}
        bordered
        headerBordered
      >
        <ProTable<AccountSummary>
          rowKey="id"
          columns={columns}
          dataSource={accounts}
          scroll={{ x: 'max-content' }}
          search={false}
          pagination={false}
          options={{ reload: () => onRefresh(), density: false, setting: false }}
          toolBarRender={() => [
            <ModalForm
              key="add"
              title={lang === 'zh' ? '添加 AWS 账户' : 'Add AWS Account'}
              trigger={
                <Button type="primary" icon={<PlusOutlined />}>
                  {lang === 'zh' ? '新增账户' : 'Add Account'}
                </Button>
              }
              modalProps={{ destroyOnClose: true }}
              initialValues={{ default_region: defaultRegion || 'ap-southeast-1', activate: true }}
              onFinish={async (values) => {
                try {
                  await api.addAccount(values as any);
                  message.success(lang === 'zh' ? '账户已加密保存' : 'Account saved securely');
                  await onRefresh();
                  return true;
                } catch (e: any) {
                  message.error(e.message);
                  return false;
                }
              }}
            >
              <ProFormText
                name="name"
                label={lang === 'zh' ? '账户备注名' : 'Account Label'}
                placeholder="e.g. Singapore Prod"
                rules={[{ required: true }]}
              />
              <ProFormText
                name="access_key_id"
                label="Access Key ID"
                placeholder="AKIA..."
                rules={[{ required: true }]}
              />
              <ProFormText.Password
                name="secret_access_key"
                label="Secret Access Key"
                rules={[{ required: true }]}
              />
              <ProFormText.Password
                name="session_token"
                label={lang === 'zh' ? 'Session Token (可选，STS 临时凭证)' : 'Session Token (Optional)'}
              />
              <ProFormSelect
                name="default_region"
                label={lang === 'zh' ? '默认区域' : 'Default Region'}
                options={regionSelectProps.options as any}
                showSearch
                fieldProps={{
                  filterOption: regionSelectProps.filterOption,
                  optionRender: regionSelectProps.optionRender,
                }}
              />
              <ProFormSwitch
                name="activate"
                label={lang === 'zh' ? '保存后立即设为当前账户' : 'Activate immediately'}
              />
            </ModalForm>,
          ]}
        />
      </ProCard>

      <ProCard
        title={lang === 'zh' ? '临时账户' : 'Temporary Account'}
        subTitle={
          lang === 'zh'
            ? '你可以在此配置临时账户（仅存于当前进程内存，不写入磁盘）'
            : 'Configure a temporary account here (in-memory only, never written to disk)'
        }
        bordered
        headerBordered
      >
        <ProForm
          layout="vertical"
          submitter={{
            searchConfig: {
              submitText: lang === 'zh' ? '使用此账户' : 'Use This Account',
            },
            resetButtonProps: { style: { display: 'none' } },
            submitButtonProps: {
              icon: <CheckCircleOutlined />,
              loading: tempLoading,
            },
          }}
          initialValues={{ default_region: defaultRegion || 'ap-southeast-1' }}
          onFinish={async (values) => {
            setTempLoading(true);
            try {
              await api.setTempAccount(values as any);
              message.success(lang === 'zh' ? '已切换到临时账户' : 'Switched to temporary account');
              await onRefresh();
            } catch (e: any) {
              message.error(e.message);
            } finally {
              setTempLoading(false);
            }
          }}
        >
          <ProForm.Group>
            <ProFormText
              name="access_key_id"
              label="Access Key ID"
              width="md"
              placeholder="AKIA..."
              fieldProps={{ prefix: <KeyOutlined /> }}
              rules={[{ required: true }]}
            />
            <ProFormText.Password
              name="secret_access_key"
              label="Secret Access Key"
              width="md"
              rules={[{ required: true }]}
            />
            <ProFormSelect
              name="default_region"
              label={lang === 'zh' ? '默认区域' : 'Default Region'}
              width="md"
              options={regionSelectProps.options as any}
              showSearch
              fieldProps={{
                filterOption: regionSelectProps.filterOption,
                optionRender: regionSelectProps.optionRender,
              }}
            />
          </ProForm.Group>
        </ProForm>
      </ProCard>
    </Space>
  );
};
