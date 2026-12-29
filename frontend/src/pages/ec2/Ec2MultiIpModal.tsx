import { useCallback, useEffect, useRef, useState } from 'react';
import { DeleteOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, App, Button, Empty, Modal, Popconfirm, Space, Spin, Tag, Typography } from 'antd';
import { useAwsApi } from '../../AwsScope';
import type { Ec2Instance } from '../../types';
import { ReportTable } from '../ReportTable';
import '../network.css';

type Address = {
  private_ip: string;
  primary: boolean;
  public_ip: string;
  allocation_id?: string;
  association_id?: string;
};
type Interface = { network_interface_id: string; ips: Address[] };
type Change = 'assign_secondary' | 'unassign_secondary' | 'bind_eip' | 'release_eip';

interface Props {
  zh: boolean;
  account: string;
  onClose: () => void;
  region: string;
  instance: Ec2Instance;
  onReloadInstances: (region: string) => Promise<void>;
}

export function Ec2MultiIpModal({ zh, account, onClose, region, instance, onReloadInstances }: Props) {
  const api = useAwsApi();
  const { message } = App.useApp();
  const [interfaces, setInterfaces] = useState<Interface[]>();
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const scope = { region, instance_id: instance.instance_id };
  const load = useCallback(async () => {
    setError('');
    setInterfaces(undefined);
    try {
      const result = await api.manageIps({ region, instance_id: instance.instance_id, op: 'list' });
      if (!Array.isArray(result.interfaces)) throw new Error('Missing network interfaces');
      setInterfaces(result.interfaces);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api, region, instance.instance_id]);
  useEffect(() => { void load(); }, [load]);

  const labels = {
    assign_secondary: zh ? '新增内网 IP' : 'Add private IP',
    unassign_secondary: zh ? '移除辅助内网 IP' : 'Remove secondary IP',
    bind_eip: zh ? '绑定新 EIP' : 'Bind new EIP',
    release_eip: zh ? '解绑并释放 EIP' : 'Detach & release EIP',
  };
  async function change(op: Change, eni: Interface, ip?: Address) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setWarning('');
    try {
      await api.manageIps({
        ...scope, op, network_interface_id: eni.network_interface_id, private_ip: ip?.private_ip,
        allocation_id: ip?.allocation_id, association_id: ip?.association_id,
      });
      message.success(labels[op] + (zh ? '成功' : ' succeeded'));
    } catch (e) {
      setWarning((e as Error).message);
    } finally {
      try {
        await load();
        if (op === 'bind_eip' || op === 'release_eip') await onReloadInstances(region);
      } finally {
        locked.current = false;
        setBusy(false);
      }
    }
  }
  const context = account + ' · ' + region + ' · ' + instance.instance_id;
  function action(op: Exclude<Change, 'assign_secondary'>, eni: Interface, ip: Address) {
    const danger = op !== 'bind_eip';
    const disabled = busy || (op === 'release_eip' && !ip.association_id);
    return (
      <Popconfirm
        overlayClassName="account-remove"
        disabled={disabled}
        title={labels[op] + (zh ? '？' : '?')}
        description={
          <>
            <div>{context}</div>
            <div>{[eni.network_interface_id, ip.private_ip, ip.public_ip, ip.allocation_id].filter(Boolean).join(' · ')}</div>
            {op === 'bind_eip' && (zh ? '将申请一个可能计费的弹性 IP。' : 'Allocates a potentially billable address.')}
            {op === 'release_eip' && (zh ? '释放后无法保证找回。' : 'Recovery is not guaranteed.')}
          </>
        }
        okButtonProps={{ danger }}
        onConfirm={() => change(op, eni, ip)}
      >
        <Button disabled={disabled} type="link" danger={danger} size="small"
          aria-label={labels[op]} icon={op === 'unassign_secondary' ? <DeleteOutlined /> : undefined}>
          {op === 'unassign_secondary' ? null : labels[op]}
        </Button>
      </Popconfirm>
    );
  }

  return (
    <Modal open onCancel={onClose} footer={null} width={780}
      className="instance-dialog network-dialog" closable={!busy} keyboard={!busy} maskClosable={!busy}
      title={zh ? '管理多 IP' : 'Manage IPs'}>
      <Space direction="vertical" size="middle" className="management">
        <Typography.Text type="secondary">{context}</Typography.Text>
        {warning && <Alert showIcon type="warning" message={zh ? '请先核对地址状态' : 'Verify the addresses before retrying'} description={warning} />}
        {error ? (
          <Alert showIcon type="error" message={error}
            action={<Button icon={<ReloadOutlined />} onClick={load}>{zh ? '重新查询' : 'Retry'}</Button>} />
        ) : !interfaces ? <Spin /> : !interfaces.length ? (
          <Empty description={zh ? '未找到网卡' : 'No interfaces found'} />
        ) : interfaces.map((eni) => (
          <div key={eni.network_interface_id}>
            <div className="manage-bar">
              <Typography.Text strong copyable>{eni.network_interface_id}</Typography.Text>
              <Button size="small" type="primary" disabled={busy} icon={<PlusOutlined />}
                onClick={() => change('assign_secondary', eni)}>
                {labels.assign_secondary}
              </Button>
            </div>
            <ReportTable<Address>
              rowKey="private_ip" compactAt={570} pagination={false} dataSource={eni.ips}
              columns={[
                {
                  title: zh ? '内网 IP' : 'Private IP',
                  render: (_, ip) => <Space wrap>
                    <Typography.Text copyable>{ip.private_ip}</Typography.Text>
                    {ip.primary && <Tag color="blue">{zh ? '主 IP' : 'Primary'}</Tag>}
                  </Space>,
                },
                {
                  title: zh ? '公网 IP' : 'Public IP',
                  render: (_, ip) => ip.public_ip ? <Typography.Text copyable>{ip.public_ip}</Typography.Text> : '—',
                },
                {
                  title: zh ? '操作' : 'Actions', actions: true,
                  render: (_, ip) => <Space wrap size={0}>
                    {action(ip.allocation_id ? 'release_eip' : 'bind_eip', eni, ip)}
                    {!ip.primary && action('unassign_secondary', eni, ip)}
                  </Space>,
                },
              ]}
            />
          </div>
        ))}
      </Space>
    </Modal>
  );
}
