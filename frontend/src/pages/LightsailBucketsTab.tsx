import React, { useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  CopyOutlined,
  DeleteOutlined,
  KeyOutlined,
  PlusOutlined,
  ReloadOutlined,
  SwapOutlined,
} from '@ant-design/icons';
import {
  ModalForm,
  ProCard,
  ProDescriptions,
  ProFormSelect,
  ProFormSwitch,
  ProFormText,
} from '@ant-design/pro-components';
import { ReportTable, type ReportColumn } from './ReportTable';
import { NetworkTools } from './NetworkTools';
import { ListNotice, listEmpty, useListSearch } from './ServiceTools';
import {
  Alert,
  App,
  Button,
  Checkbox,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { useAwsApi } from '../AwsScope';
import { awsRegions, formatBytes } from '../api';
import type {
  LightsailBucketAccessKey,
  LightsailBucketBundle,
  LightsailBucketItem,
} from '../types';

interface Props {
  lang: 'zh' | 'en';
  accountKey: string;
  region: string;
  onChangeRegion: (r: string) => void;
  regionSelectProps: any;
  isMobile: boolean;
}

function generateBucketName(region: string): string {
  const shortReg = region.replace(/-/g, '').slice(0, 6).toLowerCase() || 'ls';
  const rand = Math.random().toString(36).slice(2, 8);
  return `ls-s3-${shortReg}-${rand}`;
}

export const LightsailBucketsTab: React.FC<Props> = ({
  lang,
  accountKey,
  region,
  onChangeRegion,
  regionSelectProps,
  isMobile,
}) => {
  const api = useAwsApi();
  const { message, modal } = App.useApp();
  const zh = lang === 'zh';
  const list = awsRegions.forRegion(accountKey, region).buckets;
  const snapshot = useSyncExternalStore(list.subscribe, list.get);
  const { loading } = snapshot;
  const buckets = snapshot.data?.buckets ?? [];
  const search = useListSearch(buckets, r => [r.name, r.url, r.bundle_id],
    zh ? '搜索桶名称、域名或套餐' : 'Bucket name, domain or plan');
  const [catalog, setBundles] = useState<LightsailBucketBundle[]>([]);
  const bundles = snapshot.data?.bundles?.length ? snapshot.data.bundles : catalog;
  const keyRequest = useRef(0);
  const [keyError, setKeyError] = useState<string>();
  const [bundlesLoading, setBundlesLoading] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm] = Form.useForm();

  // Connect & Keys Modal state
  const [keyModalBucket, setKeyModalBucket] = useState<{
    name: string;
    region: string;
    endpoint: string;
    url: string;
  } | null>(null);
  const [keysLoading, setKeysLoading] = useState(false);
  const [keysCreating, setKeysCreating] = useState(false);
  const [bucketKeys, setBucketKeys] = useState<LightsailBucketAccessKey[]>([]);

  // Change Bundle Modal
  const [bundleTarget, setBundleTarget] = useState<LightsailBucketItem | null>(null);

  // Delete Modal (supports forceDelete checkbox)
  const [deleteTarget, setDeleteTarget] = useState<LightsailBucketItem | null>(null);
  const [forceDelete, setForceDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [togglingBucket, setTogglingBucket] = useState<string | null>(null);

  const locked = !!togglingBucket || loading || snapshot.stale || !!snapshot.error;
  const fetchBuckets = () => list.refresh();


  const ensureBundles = async (targetRegion = region) => {
    if (bundles.length > 0) return bundles;
    setBundlesLoading(true);
    try {
      const res = await api.getLightsailBucketBundles(targetRegion);
      const list = res.bundles || [];
      setBundles(list);
      return list;
    } catch (e: any) {
      message.error(e.message);
      return [];
    } finally {
      setBundlesLoading(false);
    }
  };

  const openCreateModal = async () => {
    setCreateOpen(true);
    const list = await ensureBundles(region);
    createForm.setFieldsValue({
      bucket_name: generateBucketName(region),
      bundle_id: list[0]?.bundle_id || 'small_1_0',
      public_read: false,
      auto_create_key: true,
    });
  };

  const openKeysModal = async (
    bucket: { name: string; region: string; endpoint: string; url: string },
    preloadedKey?: LightsailBucketAccessKey | null
  ) => {
    const revision = ++keyRequest.current;
    setKeyError(undefined);
    setKeyModalBucket(bucket);
    setBucketKeys(preloadedKey ? [preloadedKey] : []);
    setKeysLoading(true);
    try {
      const res = await api.manageLightsailBucketKeys({
        region: bucket.region,
        bucket_name: bucket.name,
        op: 'list',
      });
      if (revision !== keyRequest.current) return;
      const keys = res.keys || [];
      // The creation response may be the only copy of the secret.
      if (preloadedKey?.secret_access_key) {
        const other = keys.filter(k => k.access_key_id !== preloadedKey.access_key_id);
        const matching = keys.find(k => k.access_key_id === preloadedKey.access_key_id);
        setBucketKeys([{ ...matching, ...preloadedKey }, ...other]);
      } else {
        setBucketKeys(keys);
      }
    } catch (e: any) {
      if (revision === keyRequest.current) setKeyError(e.message);
    } finally {
      if (revision === keyRequest.current) setKeysLoading(false);
    }
  };

  const handleCreateKey = async () => {
    if (!keyModalBucket) return;
    const revision = keyRequest.current;
    setKeysCreating(true);
    try {
      const res = await api.manageLightsailBucketKeys({
        region: keyModalBucket.region,
        bucket_name: keyModalBucket.name,
        op: 'create',
      });
      if (res.access_key?.saved) {
        message.success(zh ? '已生成新的专属 S3 密钥并加密留存到面板' : 'Created new S3 access key and saved in panel');
      }
      if (res.access_key && revision === keyRequest.current) {
        setBucketKeys((prev) => [res.access_key!, ...prev.filter((k) => k.access_key_id !== res.access_key!.access_key_id)]);
      }
      await fetchBuckets();
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setKeysCreating(false);
    }
  };

  const handleDeleteKey = async (accessKeyId: string) => {
    if (!keyModalBucket) return;
    const revision = keyRequest.current;
    try {
      await api.manageLightsailBucketKeys({
        region: keyModalBucket.region,
        bucket_name: keyModalBucket.name,
        op: 'delete',
        access_key_id: accessKeyId,
      });
      message.success(lang === 'zh' ? '已吊销该 S3 密钥' : 'Access key revoked');
      if (revision === keyRequest.current) setBucketKeys((prev) => prev.filter((k) => k.access_key_id !== accessKeyId));
      await fetchBuckets();
    } catch (e: any) {
      message.error(e.message);
    }
  };

  const handleTogglePublic = async (b: LightsailBucketItem, nextPublic: boolean) => {
    setTogglingBucket(b.name);
    try {
      await api.updateLightsailBucket({
        region: b.region,
        bucket_name: b.name,
        public_read: nextPublic,
      });
      message.success(
        nextPublic
          ? lang === 'zh'
            ? `已将 ${b.name} 设为公开只读`
            : `${b.name} set to Public Read`
          : lang === 'zh'
            ? `已将 ${b.name} 设为私有`
            : `${b.name} set to Private`
      );
      await fetchBuckets();
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setTogglingBucket(null);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      message.success(lang === 'zh' ? `已复制${label}` : `Copied ${label}`);
    } catch {
      message.warning(lang === 'zh' ? '复制失败，请手动选中复制' : 'Copy failed');
    }
  };

  const bundleOptions = useMemo(
    () =>
      bundles.map((b) => ({
        label: `$${b.price}/月 · ${b.storage_gb} GB 存储 · ${b.transfer_gb} GB 流量 (${b.bundle_id})`,
        value: b.bundle_id,
      })),
    [bundles]
  );

  const columns: ReportColumn<LightsailBucketItem>[] = [
    {
      title: lang === 'zh' ? '存储桶名称' : 'Bucket Name',
      dataIndex: 'name',
      render: (_, r) => (
        <Space direction="vertical" size={2}>
          <Space wrap size={6}>
            <Typography.Link
              disabled={locked}
              strong
              onClick={() =>
                openKeysModal({
                  name: r.name,
                  region: r.region,
                  endpoint: r.endpoint,
                  url: r.url,
                })
              }
            >
              {r.name}
            </Typography.Link>
            {r.saved_keys_count > 0 && (
              <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>
                {lang === 'zh' ? `${r.saved_keys_count} 组密钥` : `${r.saved_keys_count} Key(s)`}
              </Tag>
            )}
          </Space>
          <Typography.Text type="secondary" copyable={{ text: r.url }} style={{ fontSize: 12 }}>
            {r.url}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '套餐与用量' : 'Plan & Usage',
      key: 'bundle',
      render: (_, r) => (
        <Space direction="vertical" size={2}>
          <Space wrap size={6}>
            <Tag color="cyan" style={{ margin: 0 }}>
              {r.price != null ? '$' + r.price + (zh ? '/月' : '/mo') : r.bundle_id}
            </Tag>
            {r.storage_gb != null && r.transfer_gb != null && (
              <Typography.Text style={{ fontSize: 12 }}>
                {r.storage_gb} GB {lang === 'zh' ? '存储' : 'Storage'} / {r.transfer_gb} GB{' '}
                {lang === 'zh' ? '流量' : 'Transfer'}
              </Typography.Text>
            )}
          </Space>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {r.size_bytes != null
              ? `${lang === 'zh' ? '已用' : 'Used'}: ${formatBytes(r.size_bytes)}${r.object_count != null ? ` · ${r.object_count} ${lang === 'zh' ? '个对象' : 'objects'}` : ''}`
              : lang === 'zh'
                ? '用量统计按日更新（新桶暂无指标）'
                : 'Metrics update daily'}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '访问权限' : 'Access',
      dataIndex: 'public_read',
      width: 150,
      render: (_, r) => (
        <Space size={8} wrap>
          <Switch
            size="small"
            aria-label={(zh ? '允许公开访问 ' : 'Public read ') + r.name}
            disabled={locked}
            checked={r.public_read}
            loading={togglingBucket === r.name}
            onChange={checked => {
              if (!checked) return handleTogglePublic(r, false);
              modal.confirm({
                title: zh ? '允许任何人读取公开对象？' : 'Allow public read access?',
                content: r.name,
                okButtonProps: { danger: true },
                onOk: () => handleTogglePublic(r, true),
              });
            }}
          />
          <Tag color={r.public_read ? 'orange' : 'green'} style={{ margin: 0 }}>
            {r.public_read
              ? lang === 'zh'
                ? '公开只读'
                : 'Public Read'
              : lang === 'zh'
                ? '私有'
                : 'Private'}
          </Tag>
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      actions: true,
      width: 245,
      render: (_, r) => (
        <Space size={6} wrap>
          <Button disabled={locked}
            size="small"
            type="primary"
            ghost
            icon={<KeyOutlined />}
            onClick={() =>
              openKeysModal({
                name: r.name,
                region: r.region,
                endpoint: r.endpoint,
                url: r.url,
              })
            }
          >
            {lang === 'zh' ? '连接 / 密钥' : 'Connect'}
          </Button>
          <Button disabled={locked || bundlesLoading}
            size="small"
            icon={<SwapOutlined />}
            onClick={async () => {
              await ensureBundles(r.region);
              setBundleTarget(r);
            }}
          >
            {lang === 'zh' ? '改套餐' : 'Plan'}
          </Button>
          <Button disabled={locked} aria-label={(zh ? "删除存储桶 " : "Delete bucket ") + r.name}
            size="small"
            danger
            icon={<DeleteOutlined />}
            onClick={() => {
              setForceDelete(false);
              setDeleteTarget(r);
            }}
          />
        </Space>
      ),
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <NetworkTools zh={zh} title={zh ? '存储桶' : 'Buckets'} time={snapshot.updatedAt}
        count={search.visible.length} total={buckets.length} actions={<>
          <Button icon={<ReloadOutlined />} disabled={!!togglingBucket} loading={loading} onClick={fetchBuckets}>
            {zh ? '查询存储桶' : 'Query buckets'}
          </Button>
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreateModal}>
            {zh ? '创建存储桶' : 'Create bucket'}
          </Button>
        </>}>
        <Select {...regionSelectProps} aria-label={zh ? '区域' : 'Region'} value={region} onChange={onChangeRegion} />
        {search.control}
      </NetworkTools>
      <ListNotice state={snapshot} zh={zh} />
      <ReportTable<LightsailBucketItem> rowKey="name" compactAt={940}
        columns={columns} dataSource={search.visible} loading={loading} pagination={false}
        locale={{ emptyText: listEmpty(zh, snapshot, search.reset) }} />

      {/* Create Bucket Modal */}
      <ModalForm
        open={createOpen}
        onOpenChange={setCreateOpen}
        form={createForm}
        title={lang === 'zh' ? `创建 Lightsail 对象存储 (${region})` : `Create Lightsail Bucket (${region})`}
        modalProps={{ destroyOnClose: true, width: 540 }}
        onFinish={async (vals: any) => {
          try {
            const res = await api.createLightsailBucket({
              region,
              bucket_name: vals.bucket_name,
              bundle_id: vals.bundle_id,
              public_read: Boolean(vals.public_read),
              enable_versioning: false,
              auto_create_key: vals.auto_create_key !== false,
            });
            message.success(
              lang === 'zh'
                ? `存储桶 ${res.bucket_name} 创建成功`
                : `Bucket ${res.bucket_name} created`
            );
            if (res.key_error) {
              message.warning(
                lang === 'zh'
                  ? `存储桶已创建，但自动签发密钥失败：${res.key_error}`
                  : `Bucket created, key generation failed: ${res.key_error}`
              );
            }
            setCreateOpen(false);
            await fetchBuckets();
            // Open Connect & Keys modal immediately so user can copy credentials right away
            openKeysModal(
              {
                name: res.bucket_name,
                region: res.region,
                endpoint: res.endpoint,
                url: res.url,
              },
              res.access_key || null
            );
            return true;
          } catch (e: any) {
            message.error(e.message);
            return false;
          }
        }}
      >
        <ProFormText
          name="bucket_name"
          label={lang === 'zh' ? '存储桶名称（全球唯一）' : 'Bucket Name (Globally Unique)'}
          placeholder="ls-s3-apsout-xxxxxx"
          rules={[
            { required: true },
            {
              pattern: /^[a-z0-9][a-z0-9-]{1,52}[a-z0-9]$/,
              message:
                lang === 'zh'
                  ? '需为 3–54 位小写字母、数字和短横线 -，且不能以 - 开头或结尾'
                  : '3–54 lowercase letters, numbers, or hyphens; cannot start/end with -',
            },
          ]}
          fieldProps={{
            addonAfter: (
              <Tooltip title={lang === 'zh' ? '随机生成不重名桶名' : 'Generate random name'}>
                <Button
                  type="text"
                  size="small"
                  icon={<ReloadOutlined />}
                  style={{ height: 22, padding: '0 4px' }}
                  onClick={() => createForm.setFieldValue('bucket_name', generateBucketName(region))}
                />
              </Tooltip>
            ),
          }}
        />
        <ProFormSelect
          name="bundle_id"
          label={lang === 'zh' ? '存储与流量套餐（固定月费）' : 'Storage & Transfer Plan'}
          rules={[{ required: true }]}
          options={bundleOptions}
          fieldProps={{ loading: bundlesLoading }}
          extra={
            lang === 'zh'
              ? '套餐价格由 AWS 实时返回，底层兼容标准 S3 协议并自带服务端加密'
              : 'Live AWS flat-rate bundles; S3-compatible with built-in encryption'
          }
        />
        <ProFormSwitch
          name="public_read"
          label={lang === 'zh' ? '公开只读（适合图床 / 静态资源，关闭则为私有）' : 'Public Read (Private if off)'}
        />
        <ProFormSwitch
          name="auto_create_key"
          label={
            lang === 'zh'
              ? '创建后自动签发专属 S3 密钥（建完立即展示，复制即可导入服务器）'
              : 'Auto-create dedicated S3 access key immediately'
          }
        />
      </ModalForm>

      {/* S3 Connection Info & Keys Modal */}
      <Modal
        open={Boolean(keyModalBucket)}
        className="network-dialog management service-page"
        onCancel={() => { keyRequest.current++; setKeyModalBucket(null); setBucketKeys([]); }}
        footer={null}
        width={isMobile ? 'calc(100vw - 16px)' : 680}
        title={
          keyModalBucket ? (
            <Space wrap size={8}>
              <span>{lang === 'zh' ? 'S3 连接信息与密钥' : 'S3 Connection & Keys'}</span>
              <Typography.Text code style={{ fontSize: 13 }}>
                {keyModalBucket.name}
              </Typography.Text>
              <Tag color="blue" style={{ margin: 0 }}>
                {keyModalBucket.region}
              </Tag>
            </Space>
          ) : (
            ''
          )
        }
      >
        {keyModalBucket && (
          <Space direction="vertical" size={14} style={{ width: '100%', paddingTop: 4 }}>
            <ProDescriptions
              column={isMobile ? 1 : 2}
              bordered
              size="small"
              labelStyle={{ width: 108, whiteSpace: 'nowrap' }}
              dataSource={keyModalBucket}
              columns={[
                {
                  title: 'S3 Endpoint',
                  span: isMobile ? 1 : 2,
                  render: () => (
                    <Typography.Text copyable code>
                      {keyModalBucket.endpoint}
                    </Typography.Text>
                  ),
                },
                {
                  title: 'Bucket',
                  render: () => (
                    <Typography.Text copyable code>
                      {keyModalBucket.name}
                    </Typography.Text>
                  ),
                },
                {
                  title: 'Region',
                  render: () => (
                    <Typography.Text copyable code>
                      {keyModalBucket.region}
                    </Typography.Text>
                  ),
                },
                {
                  title: lang === 'zh' ? '桶访问域名' : 'Bucket URL',
                  span: isMobile ? 1 : 2,
                  render: () => (
                    <Typography.Text copyable code>
                      {keyModalBucket.url}
                    </Typography.Text>
                  ),
                },
              ]}
            />

            <ProCard
              bordered
              size="small"
              loading={keysLoading}
              title={
                <Space size={8}>
                  <KeyOutlined style={{ color: '#1677ff' }} />
                  <span>
                    {lang === 'zh'
                      ? `专属 S3 密钥（${bucketKeys.length} / 2）`
                      : `Dedicated S3 Keys (${bucketKeys.length} / 2)`}
                  </span>
                </Space>
              }
              extra={
                <Button
                  type="primary"
                  size="small"
                  icon={<PlusOutlined />}
                  loading={keysCreating}
                  disabled={keysLoading || !!keyError || bucketKeys.length >= 2}
                  onClick={handleCreateKey}
                >
                  {lang === 'zh' ? '新建密钥' : 'New Key'}
                </Button>
              }
            >
              {bucketKeys.some(k => k.saved === false) && (
                <Alert type="warning" showIcon message={zh
                  ? '密钥已生成，但未能保存到面板。关闭窗口前请复制并妥善保管。'
                  : 'Created the key, but could not save it in the panel. Copy it before closing this window.'} />
              )}
              {keyError && <Alert type="error" message={keyError} showIcon
                action={<Button onClick={() => openKeysModal(keyModalBucket, bucketKeys[0])}>{zh ? '重试' : 'Retry'}</Button>} />}
              {bucketKeys.length === 0 ? keyError ? null : (
                <Typography.Text type="secondary">
                  {lang === 'zh'
                    ? '当前存储桶还没有专属 S3 密钥，点击右上角「新建密钥」一键签发即可导入服务器使用。'
                    : 'No S3 access keys yet. Click "New Key" to create one.'}
                </Typography.Text>
              ) : (
                <Space direction="vertical" size={12} style={{ width: '100%' }}>
                  {bucketKeys.map((k) => (
                    <ProCard
                      key={k.access_key_id}
                      bordered
                      size="small"
                      type="inner"
                      title={
                        <Space wrap size={8}>
                          <Typography.Text copyable code>
                            {k.access_key_id}
                          </Typography.Text>
                          <Tag color={k.status === 'Active' ? 'green' : 'default'} style={{ margin: 0 }}>
                            {k.status}
                          </Tag>
                        </Space>
                      }
                      extra={
                        <Space size={6}>
                          {k.env_snippet && (
                            <Button
                              size="small"
                              type="primary"
                              ghost
                              icon={<CopyOutlined />}
                              onClick={() => copyText(k.env_snippet!, '.env 环境变量配置')}
                            >
                              {lang === 'zh' ? '复制 .env' : 'Copy .env'}
                            </Button>
                          )}
                          <Popconfirm
                            title={
                              lang === 'zh'
                                ? '确认吊销并删除该专属 S3 密钥？使用此密钥的服务器将立即失去访问权限。'
                                : 'Revoke and delete this S3 access key?'
                            }
                            onConfirm={() => handleDeleteKey(k.access_key_id)}
                          >
                            <Button size="small" danger icon={<DeleteOutlined />} />
                          </Popconfirm>
                        </Space>
                      }
                    >
                      {k.secret_access_key ? (
                        <Space direction="vertical" size={6} style={{ width: '100%' }}>
                          <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              Secret Access Key
                            </Typography.Text>
                            <Button
                              type="link"
                              size="small"
                              style={{ padding: 0, height: 'auto' }}
                              icon={<CopyOutlined />}
                              onClick={() => copyText(k.secret_access_key!, 'Secret Key')}
                            >
                              {lang === 'zh' ? '复制 Secret' : 'Copy Secret'}
                            </Button>
                          </Space>
                          <Input.Password readOnly value={k.secret_access_key} />
                        </Space>
                      ) : (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          {lang === 'zh'
                            ? '该密钥并非由本面板创建，AWS 不支持再次查询 Secret Key；如需完整密钥请点击上方「新建密钥」。'
                            : 'Secret key is only available for keys created via this panel.'}
                        </Typography.Text>
                      )}
                    </ProCard>
                  ))}
                </Space>
              )}
            </ProCard>
          </Space>
        )}
      </Modal>

      {/* Change Bundle Modal */}
      <ModalForm
        key={bundleTarget?.name || 'bundle-empty'}
        open={Boolean(bundleTarget)}
        onOpenChange={(open) => !open && setBundleTarget(null)}
        title={
          bundleTarget
            ? lang === 'zh'
              ? `更改存储桶套餐 (${bundleTarget.name})`
              : `Change Plan (${bundleTarget.name})`
            : ''
        }
        modalProps={{ destroyOnClose: true, width: 480 }}
        initialValues={bundleTarget ? { bundle_id: bundleTarget.bundle_id } : undefined}
        onFinish={async (vals: any) => {
          if (!bundleTarget) return false;
          try {
            await api.updateLightsailBucket({
              region: bundleTarget.region,
              bucket_name: bundleTarget.name,
              bundle_id: vals.bundle_id,
            });
            message.success(lang === 'zh' ? '存储桶套餐已更新' : 'Bucket plan updated');
            setBundleTarget(null);
            await fetchBuckets();
            return true;
          } catch (e: any) {
            message.error(e.message);
            return false;
          }
        }}
      >
        <ProFormSelect
          name="bundle_id"
          label={lang === 'zh' ? '目标套餐' : 'Target Plan'}
          rules={[{ required: true }]}
          options={bundleOptions}
        />
      </ModalForm>

      {/* Delete Bucket Confirmation Modal */}
      <Modal
        open={Boolean(deleteTarget)}
        onCancel={() => !deleting && setDeleteTarget(null)}
        title={
          deleteTarget
            ? lang === 'zh'
              ? `删除存储桶 (${deleteTarget.name})`
              : `Delete Bucket (${deleteTarget.name})`
            : ''
        }
        okText={lang === 'zh' ? '确认删除' : 'Delete'}
        okButtonProps={{ danger: true, loading: deleting }}
        onOk={async () => {
          if (!deleteTarget) return;
          setDeleting(true);
          try {
            await api.deleteLightsailBucket(deleteTarget.region, deleteTarget.name, forceDelete);
            message.success(
              lang === 'zh'
                ? `存储桶 ${deleteTarget.name} 已删除`
                : `Bucket ${deleteTarget.name} deleted`
            );
            setDeleteTarget(null);
            await fetchBuckets();
          } catch (e: any) {
            message.error(e.message);
          } finally {
            setDeleting(false);
          }
        }}
      >
        {deleteTarget && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type="warning"
              showIcon
              message={
                lang === 'zh'
                  ? `删除存储桶「${deleteTarget.name}」后数据无法恢复，且其专属 S3 密钥会同步失效。`
                  : `Deleting "${deleteTarget.name}" is permanent and revokes its S3 access keys.`
              }
            />
            <Checkbox checked={forceDelete} onChange={(e) => setForceDelete(e.target.checked)}>
              {lang === 'zh'
                ? '强制删除（自动清空桶内全部文件，避免非空桶删除失败）'
                : 'Force delete (automatically delete all objects inside bucket)'}
            </Checkbox>
          </Space>
        )}
      </Modal>
    </Space>
  );
};
