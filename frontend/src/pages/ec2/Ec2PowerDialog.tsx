import { useState } from 'react';
import { Alert, Checkbox, Modal, Space, Typography } from 'antd';
import { eligible, powerLabels, type PowerRequest } from './actions';
import { InstanceStatus, OperationSummary, sizes } from '../instances/InstanceUI';
import type { Ec2Instance } from '../../types';

export function Ec2PowerDialog({
  zh,
  request,
  context,
  busy,
  cancel,
  confirm,
}: {
  zh: boolean;
  request: PowerRequest;
  context: string;
  busy: boolean;
  cancel: () => void;
  confirm: (rows: Ec2Instance[], release: boolean) => void;
}) {
  const { rows, action, batch } = request;
  const [release, setRelease] = useState(true);
  const targets = rows.filter((row) => eligible(action, row.state));
  const deleting = action === 'terminate';
  const eips = targets.filter((r) => r.eip_allocation_id);
  const label = powerLabels[action][zh ? 0 : 1];
  const notes = {
    start: zh ? '启动后可能产生计算费用。' : 'Compute charges may apply after starting.',
    stop: zh
      ? '关机将中断连接，磁盘及保留的公网地址仍可能计费。'
      : 'Connections will drop. Disks and retained addresses may still incur charges.',
    reboot: zh ? '重启将暂时中断连接。' : 'Connections will drop during the restart.',
    terminate: zh
      ? '永久删除所列实例。请先备份需要保留的数据，并核对弹性 IP 的释放选项。'
      : 'Permanently terminate these instances. Back up your data and check Elastic IP release options.',
  };
  return (
    <Modal
      open
      className="instance-dialog"
      width={batch || deleting ? sizes.batch : sizes.ip}
      maskClosable={false}
      title={(batch ? (zh ? '批量' : 'Batch ') : '') + label}
      okText={(zh ? '确认' : 'Confirm ') + label + ' (' + targets.length + ')'}
      cancelText={zh ? '取消' : 'Cancel'}
      okButtonProps={{ disabled: targets.length === 0, danger: deleting || action === 'stop' }}
      confirmLoading={busy}
      onCancel={() => {
        if (!busy) cancel();
      }}
      onOk={() => {
        if (targets.length && !busy) confirm(targets, deleting && eips.length > 0 && release);
      }}
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <OperationSummary zh={zh} context={context} count={targets.length} selected={batch ? rows.length : undefined} />
        <Alert type={deleting ? 'error' : 'warning'} showIcon message={notes[action]} />
        {rows.map((row) => (
          <div key={row.instance_id}>
            <Space wrap>
              <Typography.Text strong>{row.name || row.instance_id}</Typography.Text>
              {row.name && <Typography.Text type="secondary">{row.instance_id}</Typography.Text>}
              <InstanceStatus state={row.state} zh={zh} />
              {!eligible(action, row.state) && (
                <Typography.Text type="warning">
                  {zh ? '跳过 · 当前状态不可操作' : 'Skipped · incompatible state'}
                </Typography.Text>
              )}
            </Space>
          </div>
        ))}
        {deleting && eips.length > 0 && (
          <Checkbox checked={release} onChange={(e) => setRelease(e.target.checked)}>
            {zh ? '终止受理且地址解绑后释放以下弹性 IP' : 'Release these EIPs after termination is accepted and addresses are detached'} (
            {eips.map((r) => r.eip_allocation_id).join(', ')})
          </Checkbox>
        )}
      </Space>
    </Modal>
  );
}
