import { sizes } from '../instances/InstanceUI';
import { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Descriptions,
  Drawer,
  Form,
  Input,
  InputNumber,
  Modal,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import {
  azure,
  type Scope,
  type AzureVM,
  type SecurityGroup,
  type SecurityRule,
} from '../../azure';
import type { Submit } from './useJobs';

type Edit = { action: 'create' | 'edit' | 'delete'; rule?: SecurityRule; openAll?: boolean };
const short = (id: string) => id.split('/')[4] + ' / ' + id.split('/').slice(7).join('/');
export default function Firewall({
  scope,
  vm,
  zh,
  submit,
  close,
}: {
  scope: Scope;
  vm: AzureVM;
  zh: boolean;
  submit: Submit;
  close: () => void;
}) {
  const [groups, setGroups] = useState<SecurityGroup[]>();
  const [chosen, setChosen] = useState<string>();
  const [edit, setEdit] = useState<Edit>();
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState('');
  const [form] = Form.useForm<SecurityRule>();
  const group = groups?.find((g) => g.id === chosen) ?? groups?.[0];
  const plan = group?.open_all;
  const allPorts = plan?.state === 'ready' ? plan.rule : undefined;
  const openAllLabel = zh ? '一键放行全部端口' : 'Open All Ports';
  const remove = edit?.action === 'delete';
  const allow = zh ? '允许' : 'Allow';
  const deny = zh ? '拒绝' : 'Deny';
  useEffect(() => {
    let active = true;
    azure
      .firewall(scope, vm)
      .then((data) => {
        if (active) setGroups(data.groups);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [scope, vm]);
  function open(next: Edit) {
    setConfirm('');
    setEdit(next);
  }
  function save(rule: Partial<SecurityRule>) {
    if (!group || !edit || (group.shared && confirm !== group.name)) return;
    submit([
      {
        title: group.name + ' / ' + rule.name + ' · ' + (zh ? '防火墙' : 'Firewall'),
        impact: 'none',
        run: (s) => azure.changeRule(s, vm, group, edit.action, rule, confirm),
      },
    ]);
    close();
  }
  let priority = 100;
  while (group?.rules.some((r) => r.priority === priority) && priority <= 4096) priority++;
  const quick = [
    ['SSH', '22'],
    ['HTTP', '80'],
    ['HTTPS', '443'],
  ];
  return (
    <Drawer
      open
      width={sizes.firewall}
      title={(zh ? '防火墙' : 'Firewall') + ' · ' + vm.group + ' / ' + vm.name}
      onClose={close}
    >
      {error ? (
        <Alert type="error" message={error} />
      ) : !groups ? (
        zh ? (
          '正在检查网卡和子网…'
        ) : (
          'Checking NICs and subnets…'
        )
      ) : !group ? (
        <Alert
          type="info"
          message={
            zh
              ? '此实例的网卡和子网均未关联网络安全组。'
              : 'No network security group on the NICs or subnets.'
          }
        />
      ) : (
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Select
            style={{ width: '100%' }}
            value={group.id}
            onChange={setChosen}
            options={groups.map((g) => ({ label: short(g.id), value: g.id }))}
          />
          <Descriptions
            column={1}
            bordered
            size="small"
            items={[
              {
                label: zh ? '当前实例关联' : 'Applies via',
                children: group.via.map((id) => <div key={id}>{short(id)}</div>),
              },
              {
                label: zh ? '安全组影响范围' : 'Affected resources',
                children: group.bindings.length
                  ? group.bindings.map((id) => <div key={id}>{short(id)}</div>)
                  : zh
                    ? '无法确认'
                    : 'Unverified',
              },
            ]}
          />
          {group.shared && (
            <Alert
              showIcon
              type="warning"
              message={
                zh
                  ? '共享、子网级或归属未确认的安全组。编辑会影响全部关联资源，包括子网内其他实例。'
                  : 'Shared, subnet-level or unverified NSG. Changes affect all linked resources and VMs on these subnets.'
              }
            />
          )}
          <Space wrap>
            <Typography.Text strong>{zh ? '入站规则' : 'Inbound rules'}</Typography.Text>
            <Button type="primary" onClick={() => open({ action: 'create' })}>
              {zh ? '添加规则' : 'Add rule'}
            </Button>
            {quick.map(([name, ports]) => (
              <Button
                key={name}
                onClick={() =>
                  open({
                    action: 'create',
                    rule: {
                      name: 'allow-' + name.toLowerCase(),
                      priority,
                      ports,
                      source: '',
                      protocol: 'Tcp',
                      access: 'Allow',
                    } as SecurityRule,
                  })
                }
              >
                {zh ? '放行 ' : 'Allow '}
                {name}
              </Button>
            ))}
            <Button
              type="primary"
              danger
              disabled={!allPorts}
              onClick={() => open({ action: 'create', openAll: true })}
            >
              {plan?.state === 'open'
                ? zh ? '已放行全部端口' : 'All ports open'
                : openAllLabel}
            </Button>
          </Space>
          {plan?.state === 'blocked' && (
            <Alert
              type="warning"
              showIcon
              message={
                zh
                  ? '没有可优先于拒绝规则执行的空闲优先级，请先检查入站规则。'
                  : 'No free priority ahead of deny rules. Review inbound rules first.'
              }
            />
          )}

          <Typography.Text type="secondary">
            {zh
              ? '优先级数字越小越先执行。多层安全组需要分别允许。默认规则只读。'
              : 'Lower numbers run first. Each NSG must allow traffic. Default rules are read-only.'}
          </Typography.Text>
          <Table<SecurityRule>
            size="small"
            rowKey="name"
            dataSource={group.rules}
            scroll={{ x: 830 }}
            pagination={false}
            columns={[
              { title: zh ? '优先级' : 'Priority', dataIndex: 'priority', width: 76 },
              {
                title: zh ? '名称' : 'Name',
                render: (_, r) => <span title={r.description}>{r.name}</span>,
              },
              {
                title: zh ? '操作' : 'Access',
                render: (_, r) => (
                  <Tag color={r.access === 'Allow' ? 'green' : 'red'}>
                    {r.access === 'Allow' ? allow : deny}
                  </Tag>
                ),
              },
              { title: zh ? '协议' : 'Protocol', dataIndex: 'protocol' },
              { title: zh ? '目标端口' : 'Port', dataIndex: 'ports' },
              {
                title: zh ? '来源 / 端口' : 'Source / port',
                render: (_, r) => (
                  <span style={{ overflowWrap: 'anywhere' }}>
                    {r.source} · {r.source_ports}
                  </span>
                ),
              },
              { title: zh ? '目标' : 'Destination', dataIndex: 'destination' },
              {
                title: zh ? '管理' : 'Actions',
                width: 125,
                render: (_, rule) =>
                  rule.default ? (
                    zh ? (
                      '默认'
                    ) : (
                      'Default'
                    )
                  ) : (
                    <Space size={0}>
                      <Button
                        type="link"
                        size="small"
                        onClick={() => open({ action: 'edit', rule })}
                      >
                        {zh ? '编辑' : 'Edit'}
                      </Button>
                      <Button
                        type="link"
                        danger
                        size="small"
                        onClick={() => open({ action: 'delete', rule })}
                      >
                        {zh ? '删除' : 'Delete'}
                      </Button>
                    </Space>
                  ),
              },
            ]}
          />
          {edit && (
            <Modal
              open
              maskClosable={false}
              title={
                (edit.openAll
                  ? openAllLabel
                  : remove
                  ? zh
                    ? '删除规则'
                    : 'Delete rule'
                  : edit.action === 'edit'
                    ? zh
                      ? '编辑规则'
                      : 'Edit rule'
                    : zh
                      ? '添加规则'
                      : 'Add rule') +
                ' · ' +
                group.name
              }
              onCancel={() => setEdit(undefined)}
              destroyOnClose
              onOk={() => {
                if (edit.openAll) {
                  if (allPorts) save(allPorts);
                } else if (remove) save(edit.rule!);
                else form.submit();
              }}
              okText={edit.openAll ? (zh ? '确认放行' : 'Open all ports') : undefined}
              okButtonProps={{
                danger: remove || edit.openAll,
                disabled: (group.shared && confirm !== group.name) || (edit.openAll && !allPorts),
              }}
            >
              {edit.openAll ? (
                <Alert
                  type="warning"
                  showIcon
                  message={
                    zh
                      ? '允许所有 IPv4 和 IPv6 来源访问该安全组的全部入站端口和协议？'
                      : 'Allow all inbound ports and protocols from any IPv4 or IPv6 address in this NSG?'
                  }
                  description={
                    zh
                      ? `将添加 ${allPorts?.name}（优先级 ${allPorts?.priority}）。此规则会优先于后续拒绝规则生效。其他安全组仍单独生效。`
                      : `Adds ${allPorts?.name} at priority ${allPorts?.priority}, overriding later denies. Other NSGs still apply.`
                  }
                />
              ) : remove ? (
                <Alert
                  type="warning"
                  message={
                    edit.rule!.name +
                    ' · ' +
                    edit.rule!.access +
                    ' · ' +
                    edit.rule!.source +
                    ' → ' +
                    edit.rule!.ports
                  }
                />
              ) : (
                <Form
                  key={edit.rule?.name || 'new'}
                  form={form}
                  layout="vertical"
                  preserve={false}
                  onFinish={save}
                  initialValues={edit.rule ?? { priority, protocol: 'Tcp', access: 'Allow' }}
                >
                  <Form.Item
                    name="name"
                    label={zh ? '规则名' : 'Rule name'}
                    rules={[{ required: true, pattern: /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/ }]}
                  >
                    <Input disabled={edit.action === 'edit'} />
                  </Form.Item>
                  <Space wrap align="start">
                    <Form.Item
                      name="priority"
                      label={zh ? '优先级' : 'Priority'}
                      rules={[
                        { required: true },
                        {
                          validator: (_, n) =>
                            group.rules.some((r) => r.priority === n && r.name !== edit.rule?.name)
                              ? Promise.reject(zh ? '优先级重复' : 'Priority in use')
                              : Promise.resolve(),
                        },
                      ]}
                    >
                      <InputNumber min={100} max={4096} precision={0} style={{ width: 124 }} />
                    </Form.Item>
                    <Form.Item name="protocol" label={zh ? '协议' : 'Protocol'}>
                      <Select
                        style={{ width: 125 }}
                        options={['Tcp', 'Udp', '*', 'Icmp', 'Ah', 'Esp'].map((value) => ({
                          value,
                        }))}
                      />
                    </Form.Item>
                    <Form.Item name="access" label={zh ? '操作' : 'Access'}>
                      <Select
                        style={{ width: 110 }}
                        options={[
                          { value: 'Allow', label: allow },
                          { value: 'Deny', label: deny },
                        ]}
                      />
                    </Form.Item>
                  </Space>
                  <Form.Item
                    name="ports"
                    label={zh ? '目标端口或范围' : 'Destination ports'}
                    rules={[{ required: true }]}
                  >
                    <Input placeholder="22, 80, 8000-8090" />
                  </Form.Item>
                  <Form.Item
                    name="source"
                    label={zh ? '来源 IP / CIDR / 服务标记' : 'Source IP / CIDR / service tag'}
                    rules={[{ required: true }]}
                    extra={
                      zh
                        ? '* 表示所有来源。访问管理端口时建议限制到自己的 IP。'
                        : '* means all sources. Limit admin ports to your IP.'
                    }
                  >
                    <Input
                      disabled={edit.rule?.source.toLowerCase().startsWith('/subscriptions/')}
                      placeholder="203.0.113.8/32"
                    />
                  </Form.Item>
                  {edit.action === 'edit' && (
                    <Typography.Text type="secondary">
                      {zh ? '保留来源端口和目标地址' : 'Source port and destination stay unchanged'}{' '}
                      · {edit.rule?.source_ports} → {edit.rule?.destination}
                    </Typography.Text>
                  )}
                </Form>
              )}
              {group.shared && (
                <div style={{ marginTop: 12 }}>
                  <Alert
                    type="warning"
                    message={
                      zh
                        ? '所有关联资源均受影响，请输入安全组名确认'
                        : 'All bindings affected. Type the NSG name to confirm.'
                    }
                  />
                  <Input
                    value={confirm}
                    onChange={(e) => setConfirm(e.target.value)}
                    placeholder={group.name}
                  />
                </div>
              )}
            </Modal>
          )}
        </Space>
      )}
    </Drawer>
  );
}
