import { sizes } from '../instances/InstanceUI';
import { useState } from 'react';
import { Alert, Button, Form, Input, Modal, Popconfirm, Radio, Space, Typography } from 'antd';
import { azure, type AzureVM, type Scope, type Login } from '../../azure';

export default function Connection({ zh, vm, scope }: { zh: boolean; vm: AzureVM; scope: Scope }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [login, setLogin] = useState<Login>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [form] = Form.useForm<Login>();
  const kind = Form.useWatch('kind', form);
  async function update(action: 'read' | 'save' | 'remove', value?: Login) {
    setBusy(true);
    setError('');
    try {
      const data = await azure.credentials(scope, vm, action, value);
      const next = action === 'save' ? value : data.login;
      setLogin(next);
      setPending(!!data.pending);
      setEditing(!next && !data.pending);
      form.resetFields();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  function download() {
    if (login?.kind !== 'key') return;
    const url = URL.createObjectURL(new Blob([login.secret], { type: 'application/octet-stream' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = vm.name + '.pem';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <>
      <Button
        size="small"
        type="link"
        disabled={!vm.vm_id}
        onClick={() => {
          setOpen(true);
          update('read');
        }}
      >
        {zh ? '连接' : 'Connect'}
      </Button>
      <Modal
        open={open}
        width={sizes.connect}
        title={(zh ? '连接 · ' : 'Connect · ') + vm.name}
        footer={null}
        destroyOnClose
        closable={!busy}
        keyboard={!busy}
        maskClosable={false}
        onCancel={() => {
          form.resetFields();
          setOpen(false);
          setLogin(undefined);
          setPending(false);
          setEditing(false);
          setError('');
        }}
      >
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          {(vm.public_ips.length ? vm.public_ips : [vm.private_ips[0] || vm.name]).map(
            (address) => (
              <Typography.Text key={address} copyable>
                {address}
              </Typography.Text>
            )
          )}
          <Alert
            type="info"
            showIcon
            message={
              zh
                ? '仅在面板加密保存凭证，不修改 Azure 登录设置。面板管理员可以查看。'
                : 'Encrypted panel storage only. Panel admins can view credentials. Azure login settings stay unchanged.'
            }
          />
          {busy && (zh ? '正在核对虚拟机…' : 'Verifying VM…')}
          {error && <Alert type="error" message={error} />}
          {pending && (
            <Alert
              type="warning"
              showIcon
              message={
                zh
                  ? '正在等待部署结果，暂时无法读取创建密码。'
                  : 'Waiting for deployment confirmation before showing the password.'
              }
              action={
                <Space wrap>
                  <Button loading={busy} onClick={() => update('read')}>
                    {zh ? '重新核对' : 'Check again'}
                  </Button>
                  <Button disabled={busy} onClick={() => setEditing(true)}>
                    {zh ? '手动保存' : 'Save manually'}
                  </Button>
                </Space>
              }
            />
          )}
          {login && !editing && (
            <>
              <Space wrap>
                <Typography.Text type="secondary">{zh ? '登录用户' : 'Username'}</Typography.Text>
                <Typography.Text copyable>{login.username}</Typography.Text>
              </Space>
              {login.kind === 'key' ? (
                <Button onClick={download}>
                  {zh ? '下载 SSH 私钥' : 'Download SSH private key'}
                </Button>
              ) : (
                <Space wrap>
                  <Input.Password
                    aria-label={zh ? '登录密码' : 'Password'}
                    value={login.secret}
                    readOnly
                    autoComplete="off"
                    style={{ width: 260 }}
                  />
                  <Typography.Text copyable={{ text: login.secret }}>
                    {zh ? '复制密码' : 'Copy password'}
                  </Typography.Text>
                </Space>
              )}
              <Space>
                <Button disabled={busy} onClick={() => setEditing(true)}>
                  {zh ? '替换凭证' : 'Replace'}
                </Button>
                <Popconfirm
                  title={zh ? '移除面板中保存的凭证？' : 'Remove saved credentials?'}
                  onConfirm={() => update('remove')}
                >
                  <Button danger disabled={busy}>
                    {zh ? '移除' : 'Remove'}
                  </Button>
                </Popconfirm>
              </Space>
            </>
          )}
          <Form
            form={form}
            layout="vertical"
            style={{ display: editing ? 'block' : 'none' }}
            disabled={busy}
            autoComplete="off"
            initialValues={{ kind: 'password' }}
            onFinish={(value) => update('save', value)}
          >
            <Form.Item
              name="username"
              label={zh ? '登录用户' : 'Username'}
              rules={[{ required: true, whitespace: true }]}
            >
              <Input maxLength={128} />
            </Form.Item>
            <Form.Item name="kind">
              <Radio.Group
                onChange={() => form.setFieldValue('secret', '')}
                options={[
                  { value: 'password', label: zh ? '密码' : 'Password' },
                  { value: 'key', label: zh ? 'SSH 私钥' : 'SSH private key' },
                ]}
              />
            </Form.Item>
            <Form.Item name="secret" rules={[{ required: true, whitespace: true }]}>
              {kind === 'key' ? (
                <Input.TextArea
                  rows={5}
                  spellCheck={false}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                />
              ) : (
                <Input.Password autoComplete="new-password" />
              )}
            </Form.Item>
            <Button htmlType="submit" type="primary" loading={busy}>
              {zh ? '加密保存' : 'Save encrypted'}
            </Button>
          </Form>
        </Space>
      </Modal>
    </>
  );
}
