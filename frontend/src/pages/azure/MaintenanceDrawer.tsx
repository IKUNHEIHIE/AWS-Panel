import { sizes } from '../instances/InstanceUI';
import { regionName, sizeName } from './regions';
import { useSheet } from './Estimate';
import { hourlyPrice, money, monthly } from './cost';
import { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Descriptions,
  Drawer,
  Modal,
  Form,
  Input,
  Select,
  Space,
  Typography,
} from 'antd';
import {
  azure,
  type AzureVM,
  type Maintenance,
  type MaintenanceAction,
  type Scope,
} from '../../azure';
import type { Submit } from './useJobs';

type Props = {
  vm: AzureVM;
  zh: boolean;
  scope: Scope;
  action: MaintenanceAction;
  submit: Submit;
  close: () => void;
};
type Fields = {
  size?: string;
  password?: string;
  repeat?: string;
  confirm: string;
  acknowledge?: boolean;
};
export default function MaintenanceDrawer({ vm, zh, scope, action, submit, close }: Props) {
  const [info, setInfo] = useState<Maintenance>();
  const [error, setError] = useState('');
  const [form] = Form.useForm<Fields>();
  const [review, setReview] = useState(false);
  const resize = action === 'resize';
  const reinstall = action === 'reimage';
  const title = resize
    ? zh
      ? '调整规格'
      : 'Resize'
    : reinstall
      ? zh
        ? '重装系统'
        : 'Reimage'
      : zh
        ? '重置密码'
        : 'Reset password';
  const size = Form.useWatch('size', form);
  const p = info?.profile;
  const password = !resize && (!reinstall || !p?.ssh_only);
  const supported =
    !!p &&
    (resize
      ? !!info?.sizes.some((s) => s.name !== p.size)
      : reinstall
        ? p.can_reimage
        : p.can_reset);
  useEffect(() => {
    let active = true;
    azure
      .maintenance(scope, vm, resize)
      .then((v) => {
        if (active) setInfo(v);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [scope, vm, resize]);
  const compute = useSheet(scope, resize ? vm.region : undefined, 'compute');
  const rate = (name: string) => hourlyPrice(compute, name, p?.spot, vm.os);
  const rates =
    p && size && compute !== undefined ? [rate(p.size) ?? null, rate(size) ?? null] : undefined;
  function finish(values: Fields) {
    if (!supported || !p) return;
    if (!review) {
      setReview(true);
      return;
    }
    const data = {
      confirm: values.confirm,
      size: values.size,
      password: password ? values.password : undefined,
      acknowledge: values.acknowledge,
    };
    submit([
      {
        title: vm.group + ' / ' + vm.name + ' · ' + title,
        impact: action === 'reset-password' ? 'none' : 'vm',
        run: (s) => azure.maintain(s, vm, action, p, data),
      },
    ]);
    close();
  }
  const price = (n: number | null) =>
    n == null ? (zh ? '无报价' : 'Unavailable') : '$' + n.toFixed(5) + '/h';
  const footer = (
    <Space style={{ width: '100%', justifyContent: 'flex-end' }}>
      <Button onClick={() => (review ? setReview(false) : close())}>
        {review ? (zh ? '上一步' : 'Back') : zh ? '取消' : 'Cancel'}
      </Button>
      <Button
        type="primary"
        danger={review}
        disabled={!supported || (resize && (!size || !rates))}
        onClick={() => form.submit()}
      >
        {review ? (zh ? '确认' : 'Confirm ') + title : zh ? '检查配置' : 'Review'}
      </Button>
    </Space>
  );
  const body = (
    <>
      {error ? (
        <Alert type="error" message={error} />
      ) : !p ? (
        zh ? (
          '正在核对虚拟机配置…'
        ) : (
          'Checking configuration…'
        )
      ) : (
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Descriptions
            column={1}
            size="small"
            bordered
            items={[
              {
                label: zh ? '目标' : 'Target',
                children:
                  vm.group +
                  ' / ' +
                  vm.name +
                  ' · ' +
                  regionName(vm.region, zh) +
                  ' · ' +
                  scope.subscription.slice(-6),
              },
              {
                label: zh ? '当前规格' : 'Current size',
                children: sizeName(p.size, zh) + (p.spot ? ' · Spot' : '') + ' · ' + p.state,
              },
              { label: zh ? '管理员' : 'Admin', children: p.user || '—' },
              ...(reinstall
                ? [
                    {
                      label: zh ? '重装镜像' : 'Source image',
                      children: [p.image, p.sku].filter(Boolean).join(' / ') || '—',
                    },
                    {
                      label: zh ? '旧系统盘' : 'Old OS disk',
                      children: (
                        <>
                          <div>{p.os_disk?.split('/').pop()}</div>
                          <Typography.Text type="danger">
                            {p.os_action === 'Delete'
                              ? zh
                                ? '永久删除，无法恢复'
                                : 'Permanently deleted'
                              : zh
                                ? '分离保留，可能继续计费'
                                : 'Detached and retained, charges may continue'}
                          </Typography.Text>
                        </>
                      ),
                    },
                    {
                      label: zh ? '保留数据盘' : 'Data disks retained',
                      children:
                        p.data_disks.map((d) => d.name + ' (LUN ' + d.lun + ')').join(', ') || '—',
                    },
                  ]
                : []),
            ]}
          />
          {!supported ? (
            <Alert
              type="warning"
              message={
                resize
                  ? zh
                    ? '暂无其他可用规格。解除分配后可能有更多选择。'
                    : 'No alternatives. Deallocating may make more sizes available.'
                  : reinstall
                    ? zh
                      ? '仅支持有原始镜像及可识别登录配置的 Linux 托管系统盘。'
                      : 'Requires a Linux managed OS disk, original image and known sign-in method.'
                    : zh
                      ? '仅支持运行中的 Linux 虚拟机。'
                      : 'Requires a running Linux VM.'
              }
            />
          ) : (
            <Form form={form} layout="vertical" onFinish={finish} autoComplete="off">
              {resize && (
                <>
                  <Form.Item
                    name="size"
                    label={zh ? '新规格' : 'New size'}
                    rules={[{ required: true }]}
                  >
                    <Select
                      showSearch
                      disabled={review}
                      optionFilterProp="label"
                      options={info!.sizes
                        .filter((v) => v.name !== p.size)
                        .map((v) => ({
                          value: v.name,
                          label:
                            sizeName(v.name, zh) +
                            ' · ' +
                            v.cpu +
                            'C' +
                            v.memory_mb / 1024 +
                            'G · ' +
                            money(monthly(rate(v.name)), zh),
                          disabled: v.max_disks < p.data_disks.length,
                        }))}
                    />
                  </Form.Item>
                  {size && (
                    <div style={{ marginBottom: 16 }}>
                      <Typography.Text strong>
                        {vm.os} {p.spot && 'Spot '}
                        {zh ? '计算参考价（美元）' : 'compute estimate (USD)'}
                      </Typography.Text>
                      <div>
                        {!rates
                          ? zh
                            ? '正在查询价格…'
                            : 'Loading prices…'
                          : price(rates[0]) + ' → ' + price(rates[1])}
                      </div>
                      {rates && rates[0] != null && rates[1] != null && (
                        <div>
                          {zh ? '每 730 小时差额 ' : 'Change per 730h '}
                          {((rates[1] - rates[0]) * 730).toFixed(2)} USD
                        </div>
                      )}
                    </div>
                  )}
                  <Alert
                    showIcon
                    type="warning"
                    message={
                      zh
                        ? '调整规格可能重启并中断连接，临时盘数据可能丢失。新规格可能不享受免费额度，报价不含许可、磁盘与网络。'
                        : 'May reboot, disconnect or lose temporary storage. Free allowances may not apply. Excludes licenses, disk and network.'
                    }
                  />
                </>
              )}

              {reinstall && (
                <Alert
                  showIcon
                  type="error"
                  message={
                    zh
                      ? '将使用原镜像重建系统盘并中断服务。请先备份，原系统内的修改不会迁移。'
                      : 'Rebuilds from the source image and interrupts service. Back up first. OS changes are not migrated.'
                  }
                  description={
                    p.ssh_only
                      ? zh
                        ? '沿用原部署公钥。请确认有对应私钥，原托管密码将清除。'
                        : 'Reuses original SSH keys. Keep the matching private key. Any stored password will be removed.'
                      : undefined
                  }
                />
              )}
              {password && (
                <>
                  <Alert
                    showIcon
                    type="warning"
                    style={{ marginTop: 12 }}
                    message={
                      zh
                        ? '云端成功后，新密码会替换本地托管凭证。请先另存原凭证。'
                        : 'On success the new password replaces the stored login. Save the previous credential first.'
                    }
                    description={
                      !reinstall
                        ? zh
                          ? 'VMAccess 会启用 SSH 密码登录，可能需要重新启用 Entra 登录。'
                          : 'VMAccess enables SSH password sign-in. Entra sign-in may need to be re-enabled.'
                        : undefined
                    }
                  />
                  <div style={{ display: review ? 'none' : 'block', marginTop: 16 }}>
                    <Form.Item
                      label={zh ? '新密码' : 'New password'}
                      name="password"
                      rules={[
                        { required: true },
                        {
                          validator: (_, s) =>
                            /^[!-~]{12,72}$/.test(s || '') &&
                            [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter((r) => r.test(s))
                              .length >= 3
                              ? Promise.resolve()
                              : Promise.reject(
                                  zh
                                    ? '12–72 位，大小写字母、数字和符号至少三类'
                                    : '12–72 characters, use at least three character classes'
                                ),
                        },
                      ]}
                    >
                      <Input.Password autoComplete="new-password" />
                    </Form.Item>
                    <Form.Item
                      label={zh ? '重复密码' : 'Repeat password'}
                      name="repeat"
                      dependencies={['password']}
                      rules={[
                        { required: true },
                        {
                          validator: (_, s) =>
                            s === form.getFieldValue('password')
                              ? Promise.resolve()
                              : Promise.reject(zh ? '密码不一致' : 'Passwords differ'),
                        },
                      ]}
                    >
                      <Input.Password autoComplete="new-password" />
                    </Form.Item>
                  </div>
                </>
              )}
              {review && (
                <>
                  {reinstall && (
                    <Form.Item
                      name="acknowledge"
                      valuePropName="checked"
                      rules={[
                        {
                          validator: (_, ok) =>
                            ok
                              ? Promise.resolve()
                              : Promise.reject(zh ? '请确认重装风险' : 'Confirm the consequences'),
                        },
                      ]}
                    >
                      <Checkbox>
                        {zh
                          ? '我已备份并确认上述磁盘和凭证处理方式'
                          : 'I have backups and confirm the disk and login changes'}
                      </Checkbox>
                    </Form.Item>
                  )}
                  <Form.Item
                    style={{ marginTop: 16 }}
                    label={zh ? '输入虚拟机名称以确认' : 'Type VM name to confirm'}
                    name="confirm"
                    rules={[
                      { required: true },
                      {
                        validator: (_, v) =>
                          v === vm.name
                            ? Promise.resolve()
                            : Promise.reject(zh ? '名称不匹配' : 'Name mismatch'),
                      },
                    ]}
                  >
                    <Input placeholder={vm.name} autoComplete="off" />
                  </Form.Item>
                </>
              )}
            </Form>
          )}
        </Space>
      )}
    </>
  );
  const heading = title + ' · ' + vm.name;
  return action === 'reset-password' ? (
    <Modal
      open
      width={sizes.password}
      maskClosable={false}
      title={heading}
      onCancel={close}
      footer={footer}
    >
      {body}
    </Modal>
  ) : (
    <Drawer
      open
      width={sizes.maintenance}
      maskClosable={false}
      title={heading}
      onClose={close}
      footer={footer}
    >
      {body}
    </Drawer>
  );
}
