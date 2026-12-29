import type { ReactNode } from 'react';
import { Button, Dropdown, Space, Tag, Typography, type MenuProps } from 'antd';
import { DownOutlined, ReloadOutlined, RocketOutlined } from '@ant-design/icons';
import './instances.css';

type Language = { zh: boolean };
export const sizes = {
  launch: 760,
  detail: 560,
  connect: 620,
  firewall: 940,
  maintenance: 560,
  password: 520,
  batch: 620,
  ip: 560,
};

export function InstanceToolbar({
  zh,
  info,
  count,
  batch,
  region,
  extra,
  loading,
  refresh,
  launch,
  disabled,
  canQuery = true,
}: Language & {
  info: ReactNode;
  count?: number;
  batch: ReactNode;
  region: ReactNode;
  extra?: ReactNode;
  loading: boolean;
  refresh: () => void;
  launch: () => void;
  disabled?: boolean;
  canQuery?: boolean;
}) {
  return (
    <div className="instance-bar">
      <div className="instance-toolbar">
        <div className="instance-info">
          <Typography.Text strong style={{ fontSize: 16 }}>
            {zh ? '实例列表' : 'Instances'}
            {count !== undefined && !loading && <Typography.Text type="secondary"> ({count})</Typography.Text>}
          </Typography.Text>
          {info}
          {extra}
        </div>
        <div className="instance-filters">
          {batch}
          {region}
          <Button icon={<ReloadOutlined />} loading={loading} disabled={!canQuery} onClick={refresh}>
            {zh ? '查询实例' : 'Refresh instances'}
          </Button>
          <Button type="primary" icon={<RocketOutlined />} disabled={disabled} onClick={launch}>
            {zh ? '创建实例' : 'Create instance'}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function ActionMenu({
  zh,
  count,
  disabled,
  menu,
}: Language & { count?: number; disabled?: boolean; menu: MenuProps }) {
  const batch = count !== undefined;
  return (
    <Dropdown trigger={['click']} disabled={disabled || count === 0} menu={menu}>
      <Button
        size={batch ? 'middle' : 'small'}
        type={batch ? 'default' : 'link'}
        disabled={disabled || count === 0}
      >
        {batch ? (zh ? '批量操作' : 'Batch') + ' (' + count + ')' : zh ? '更多' : 'More'}
        <DownOutlined style={{ fontSize: 11 }} />
      </Button>
    </Dropdown>
  );
}

export function InstanceStatus({
  state,
  zh,
  azure = false,
}: Language & { state: string; azure?: boolean }) {
  const labels: Record<string, string> = {
    running: '运行中',
    pending: '启动中',
    starting: '启动中',
    stopping: '关机中',
    stopped: '已停止',
    deallocated: '已解除分配',
    deallocating: '解除分配中',
    terminated: '已终止',
    'shutting-down': '终止中',
    unknown: '未知',
  };
  const color =
    state === 'running'
      ? 'success'
      : ['starting', 'stopping', 'pending', 'deallocating', 'shutting-down'].includes(state)
        ? 'processing'
        : 'default';
  return (
    <Tag color={color} className="instance-status">
      {zh ? (labels[state] ?? state) : state}
      {azure && state === 'stopped' && (zh ? '（仍计费）' : ' (billed)')}
    </Tag>
  );
}

export function Addresses({ ips, eip }: { ips: string[]; eip?: boolean }) {
  return ips.length ? (
    <div className="instance-addresses">
      {ips.map((ip) => (
        <div key={ip}>
          <Typography.Text copyable={{ text: ip }}>
            <span>{ip}</span>
          </Typography.Text>
          {eip && !ip.includes(':') && <Tag color="gold">EIP</Tag>}
        </div>
      ))}
    </div>
  ) : (
    <>—</>
  );
}

export function RowActions({
  zh,
  details,
  children,
}: Language & { details: () => void; children: ReactNode }) {
  return (
    <Space wrap size={2} className="instance-actions">
      <Button type="link" size="small" onClick={details}>
        {zh ? '详情' : 'Details'}
      </Button>
      {children}
    </Space>
  );
}

export function OperationSummary({ zh, context, count, selected }: Language & {
  context: string;
  count: number;
  selected?: number;
}) {
  return (
    <div className="instance-operation-summary">
      <Typography.Text type="secondary">{context}</Typography.Text>
      {selected !== undefined && (
        <Space wrap size={6} aria-live="polite">
          <Typography.Text>{zh ? `已选 ${selected} 台` : `${selected} selected`}</Typography.Text>
          <Tag color="blue">{zh ? `将操作 ${count} 台` : `${count} targeted`}</Tag>
          {selected > count && (
            <Tag color="warning">{zh ? `跳过 ${selected - count} 台` : `${selected - count} skipped`}</Tag>
          )}
        </Space>
      )}
    </div>
  );
}

export function LaunchFooter({
  zh,
  summary,
  price,
  disabled,
  loading,
  cancel,
  submit,
}: Language & {
  summary: ReactNode;
  price: ReactNode;
  disabled?: boolean;
  loading: boolean;
  cancel: () => void;
  submit: () => void;
}) {
  return (
    <div className="instance-launch-footer">
      <div aria-live="polite">
        <Typography.Text strong>{price}</Typography.Text>
        <div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {summary}
          </Typography.Text>
        </div>
      </div>
      <Space>
        <Button disabled={loading} onClick={cancel}>
          {zh ? '取消' : 'Cancel'}
        </Button>
        <Button
          type="primary"
          icon={<RocketOutlined />}
          disabled={disabled}
          loading={loading}
          onClick={submit}
        >
          {zh ? '创建并启动' : 'Create and start'}
        </Button>
      </Space>
    </div>
  );
}

export function LastQuery({ time, zh }: Language & { time?: number }) {
  if (!time) return null;
  return (
    <Typography.Text
      type="secondary"
      style={{ fontSize: 12 }}
      title={
        zh
          ? '在云平台或其他标签页修改后，请手动查询。'
          : 'Refresh manually after changes in another tab or the cloud console.'
      }
    >
      {zh ? '上次查询 ' : 'Last checked '}
      {new Date(time).toLocaleDateString(zh ? 'zh-CN' : 'en-US', {
        month: 'numeric',
        day: 'numeric',
      })}{' '}
      {new Date(time).toLocaleTimeString(zh ? 'zh-CN' : 'en-US', { hour12: false })}
    </Typography.Text>
  );
}
